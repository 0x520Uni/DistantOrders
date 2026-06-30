// server/sim/systems/stationSwitch.ts
// Stationswechsel-Mechanik (G1/DIS-87, DIS-A-13 §Stationswechsel).
//
// Der Spieler kann seine aktive Station wechseln. Der Wechselbefehl ist KEIN
// sofortiger UI-Teleport: er reist wie eine normale Nachricht mit voller
// Netz-Latenz (computeArrival/A2-Routing) zur Zielstation und wird erst bei
// Ankunft wirksam (DIS-A-13). Solange der Wechsel unterwegs ist, gilt eine
// Befehls-Sperre (Command-Lock) — die bewusst riskante, „blinde" Commitment-
// Phase (DIS-A-41 §Stationswechsel): NEUE Befehle des Spielers werden gesperrt.
//
// Erfolgspfad + Lock = G1/DIS-87; Failure-Handling (Ziel vor Ankunft zerstört) =
// G2/DIS-88; Wissens-Migration beim Wechsel = G3/DIS-89 (HIER ergänzt): der
// per-Spieler Intel-Store hängt am Spieler und zieht beim Wechsel automatisch mit
// (wird NIE zurückgesetzt), und nachlaufende Reports zur alten aktiven Station
// werden auf die neue umgeroutet (`rerouteReports`) — kein Report-Verlust durch den
// Wechsel selbst.
//
// Determinismus (.claude/rules/typescript-sim.md): der Switch-Zustand lebt als
// serialisierbare Daten am WorldState (`w.stationSwitch`, Map<PlayerId, …>), kein
// Closure, kein PRNG. Die Aktivierung ist event-getrieben über die Ankunft der
// switchStation-Nachricht im Command-Intake (deliverPayload) — KEIN paralleler
// Pfad. Der `stationSwitchSystem`-Pipeline-Schritt initialisiert/wartet den
// per-Spieler-Zustand deterministisch.

import type { EntityId, PlayerId, WorldState } from '../types.js';
// Failure-Pfad (G2/DIS-88): kommt der Switch an und die Zielstation existiert nicht
// mehr, wird ein VERZÖGERTER Fehler-Report zurück zur (alten) aktiven Station des
// Spielers eingeplant — nicht instant. Wiederverwendet den Ack/Nack-Rahmen (A3,
// DIS-A-36): ein `nack` ist die bestehende, gerade verzögerte Fehler-Quittung, die
// `deliverPayload` bei Ankunft an seiner Senke in ein `CommandFailure` (dezente
// Warnung) für den Spieler übersetzt. Direkt mit der Mindest-Eigenlatenz eingeplant
// (`schedule` + MIN_LATENCY_TICKS) — Senke ist die aktive Station selbst (kein
// Zwischen-Hop), arrivalTick > Fehlschlag-Tick (nie selber Tick). Der Import wird
// ausschließlich INNERHALB der Funktionen benutzt (kein Modul-Init), daher ist der
// lazy Zyklus stationSwitch↔commands unkritisch.
import { schedule } from '../commands.js';
import { nodeExists } from '../comms/network.js';
import { COMMS_CONFIG } from '../config.js';
// Wissens-Migration (G3/DIS-89): der per-Spieler Intel-Store hängt am Spieler und
// zieht beim Wechsel automatisch mit (er wird hier NIE zurückgesetzt). Zusätzlich
// werden nachlaufende, noch zur ALTEN aktiven Station gerouteten Reports auf die
// NEUE aktive Station umgeleitet (`rerouteReports`) — kein Report-Verlust durch den
// Wechsel selbst. Wert-Import (Runtime); der Zyklus stationSwitch↔intelStore ist
// rein typseitig unkritisch und der Aufruf erfolgt nur INNERHALB von `arriveSwitch`.
import { rerouteReports } from '../intel/intelStore.js';

/**
 * Switch-Zustand eines Spielers (serialisierbar, deterministisch).
 *  - `active`  : explizit gewählte aktive Station. `null` ⇒ es gab noch keinen
 *                Wechsel; die Auflösung fällt auf die Default-Station (kleinste
 *                Owner-EntityId) zurück — konsistent zur bisherigen
 *                `activeStationOf`-Auflösung (commands.ts/reports.ts).
 *  - `pending` : ein gerade unterwegs befindlicher Wechsel. Solange ≠ `null`,
 *                gilt die Befehls-Sperre (Command-Lock). `to` = Zielstation,
 *                `arrivalTick` = Tick, ab dem die Zielstation aktiv wird.
 */
export interface PlayerSwitchState {
  active: EntityId | null;
  pending: { to: EntityId; arrivalTick: number } | null;
}

/** Lazy-Zugriff auf den Switch-Zustand eines Spielers (legt ihn bei Bedarf an). */
function ensure(w: WorldState, player: PlayerId): PlayerSwitchState {
  let st = w.stationSwitch.get(player);
  if (st === undefined) {
    st = { active: null, pending: null };
    w.stationSwitch.set(player, st);
  }
  return st;
}

/**
 * Die explizit gewählte aktive Station eines Spielers, oder `null`, wenn noch
 * kein Wechsel stattfand (dann gilt die Default-Auflösung über die kleinste
 * Owner-EntityId). Reine Lese-Funktion — verändert den Zustand NICHT (kein
 * Lazy-Init), damit sie aus den Latenz-/Report-Pfaden gefahrlos aufgerufen
 * werden kann.
 */
export function activeStationOverride(w: WorldState, player: PlayerId): EntityId | null {
  return w.stationSwitch.get(player)?.active ?? null;
}

/**
 * Ob für den Spieler gerade ein Stationswechsel unterwegs ist (Command-Lock).
 * Während dieser Phase werden NEUE Befehle des Spielers gesperrt (DIS-A-13 /
 * DIS-A-41 §Stationswechsel) — der switchStation-Befehl selbst ist davon
 * ausgenommen (er löst den Lock erst aus).
 */
export function isCommandLocked(w: WorldState, player: PlayerId): boolean {
  const st = w.stationSwitch.get(player);
  return st !== undefined && st.pending !== null;
}

/**
 * Beginnt einen Stationswechsel: merkt den unterwegs befindlichen Wechsel
 * (Ziel + Ankunfts-Tick) und aktiviert damit die Befehls-Sperre. Wird beim
 * Command-Intake aufgerufen, sobald die switchStation-Nachricht mit voller
 * Netz-Latenz eingeplant wurde (commands.ts). Die Zielstation wird HIER NOCH
 * NICHT aktiv — das geschieht erst bei Ankunft (`arriveSwitch`).
 */
export function beginSwitch(
  w: WorldState,
  player: PlayerId,
  to: EntityId,
  arrivalTick: number,
): void {
  const st = ensure(w, player);
  st.pending = { to, arrivalTick };
}

/**
 * Vollzieht einen angekommenen Stationswechsel. Event-getrieben aus dem
 * Command-Intake (deliverPayload) bei Ankunft der switchStation-Nachricht —
 * KEIN paralleler Pfad.
 *
 *  - ERFOLG (G1): existiert die Zielstation noch als gültige, dem Spieler
 *    gehörende Station, wird sie die neue aktive Station, der Lock wird gelöst.
 *  - FEHLSCHLAG (G2/DIS-88): ist die Zielstation bei Ankunft NICHT mehr da (vor
 *    Ankunft zerstört), schlägt der Wechsel STILL fehl: die alte aktive Station
 *    bleibt unangetastet (`active` wird NICHT überschrieben), der Lock wird
 *    dennoch gelöst (kein Dauer-Lock), und ein VERZÖGERTER Fehler-Report wird
 *    über das Netz zurück zur aktiven Station eingeplant — kein sofortiges
 *    Feedback (siehe `scheduleSwitchFailureReport`).
 */
export function arriveSwitch(w: WorldState, player: PlayerId, to: EntityId): void {
  const st = ensure(w, player);
  if (isValidStationOf(w, to, player)) {
    // Erfolgspfad (G1, unverändert): Zielstation aktiv, Lock weg. Der per-Spieler
    // Intel-Store wird NICHT angefasst — das Wissen hängt am Spieler und zieht mit.
    // ERWEITERUNG (G3/DIS-89): die bis hierhin gültige (alte) aktive Station VOR der
    // Aktivierung auflösen, damit nachlaufende Reports von ihr auf die neue
    // umgeroutet werden können (kein Report-Verlust durch den Wechsel selbst).
    const fromStation = resolveActiveStation(w, player);
    st.active = to;
    st.pending = null;
    if (fromStation !== null && fromStation !== to) {
      rerouteReports(w, player, fromStation, to);
    }
    return;
  }
  // Failure-Pfad (G2): Ziel vor Ankunft zerstört → still fehlschlagen.
  // Alte aktive Station bleibt aktiv (`st.active` NICHT verändert), Lock lösen.
  st.pending = null;
  scheduleSwitchFailureReport(w, player, to);
}

/**
 * Löst einen AUSSTEHENDEN Wechsel still auf (Lock weg, aktive Station UNVERÄNDERT) —
 * aber NUR, wenn er genau zu `to` gehört. Wird vom Command-Delivery (deliverPayload)
 * aufgerufen, wenn eine angekommene switchStation-Nachricht durch den LWW-Guard
 * verworfen wird (veraltet/dupliziert).
 *
 * Hintergrund (G2-Folgefix / F-007): der Lock wird beim Absenden (`beginSwitch`)
 * gesetzt, aber regulär nur über `arriveSwitch` gelöst — und das läuft ausschließlich
 * über den NICHT verworfenen Zustellpfad (`applyCommand`). Verwirft der LWW-Guard die
 * switchStation-Nachricht, bliebe der Lock daher für immer stehen (Dauer-Lock). Dieser
 * Helfer löst genau diesen Fall, ohne einen Wechsel zu vollziehen.
 *
 * Der Ziel-Abgleich (`st.pending.to === to`) schützt einen zwischenzeitlich NEU
 * gestarteten Wechsel zu einem ANDEREN Ziel: ein alter, verworfener Befehl darf dessen
 * frischen Lock nicht abräumen.
 */
export function releaseSwitchIfPending(w: WorldState, player: PlayerId, to: EntityId): void {
  const st = w.stationSwitch.get(player);
  if (st !== undefined && st.pending !== null && st.pending.to === to) {
    st.pending = null;
  }
}

/**
 * Ob `id` aktuell eine gültige, dem Spieler `player` gehörende Station ist. Reine
 * Lese-Prüfung über die realen Entities (keine verzögerte Intel) — Spawn/Destroy
 * vor Ankunft wirken automatisch.
 */
function isValidStationOf(w: WorldState, id: EntityId, player: PlayerId): boolean {
  const e = w.entities.get(id);
  return e !== undefined && e.kind === 'station' && e.owner === player;
}

/**
 * Die aktuelle aktive (Sende-/Empfangs-)Station des Spielers — die explizit
 * gewählte (`active`), falls sie noch eine gültige Owner-Station ist, sonst die
 * deterministische Default-Station mit der kleinsten Owner-`EntityId`. Identisch
 * zur Auflösung in commands.ts/reports.ts (`activeStationOf`), hier lokal, um den
 * Fehler-Report an den korrekten alten Knoten zu hängen. `null`, wenn der Spieler
 * keine Station mehr besitzt.
 */
function resolveActiveStation(w: WorldState, player: PlayerId): EntityId | null {
  const override = activeStationOverride(w, player);
  if (override !== null && isValidStationOf(w, override, player)) return override;
  let best: EntityId | null = null;
  for (const e of w.entities.values()) {
    if (e.kind !== 'station' || e.owner !== player) continue;
    if (best === null || e.id < best) best = e.id;
  }
  return best;
}

/**
 * Plant den VERZÖGERTEN Fehler-Report eines fehlgeschlagenen Stationswechsels ein
 * (G2/DIS-88): die Zielstation `to` war bei Ankunft nicht mehr vorhanden. Der
 * Spieler erfährt das NICHT sofort, sondern über das Netz mit voller Latenz — als
 * `nack` aus dem Ack/Nack-Rahmen (A3, DIS-A-36), den `deliverPayload` bei Ankunft
 * an seiner Senke in ein `CommandFailure` (dezente Warnung) übersetzt.
 *
 * Adressiert an die (alte) aktive Station `from`: das Signal nennt `from` als
 * `origFrom`, sodass der Owner dieser Station der Adressat der Warnung ist
 * (`failureRecipient` löst über `signal.origFrom` auf). `origDest = to` trägt das
 * ursprünglich angepeilte (zerstörte) Wechselziel als Kontext.
 *
 * Zustellung VERZÖGERT, NIE instant: Senke ist die aktive Station selbst (`from`).
 * Die Selbst-Zustellung „aktive Station meldet an sich selbst" lässt sich nicht über
 * das Netz hoppen (kein Zwischenknoten) — wie `reports.ts` für seinen Quelle==Senke-
 * Fall wird das `nack` daher direkt mit der Mindest-Eigenlatenz (`MIN_LATENCY_TICKS
 * ≥ 1`) eingeplant: Ankunft erst in einem FOLGE-Tick, nie im Fehlschlag-Tick. Ein
 * `try`-Routing über `sendRouted` ist nicht nötig, da Quelle == Senke nie einen Hop
 * ergibt (`dijkstra` liefert `[from]`).
 *
 * Lässt sich keine aktive Station auflösen (Spieler ohne Station) oder ist sie kein
 * Comms-Knoten, verfällt der Report still (kein Adressat) — der Wechsel bleibt
 * trotzdem korrekt fehlgeschlagen.
 */
function scheduleSwitchFailureReport(w: WorldState, player: PlayerId, to: EntityId): void {
  const from = resolveActiveStation(w, player);
  if (from === null || !nodeExists(w, from)) return; // kein Adressat → still verwerfen.
  schedule(
    w,
    { kind: 'nack', signal: { origFrom: from, origDest: to, atNode: from } },
    w.tick + COMMS_CONFIG.MIN_LATENCY_TICKS,
  );
}

/**
 * Pipeline-Schritt 2-naher Wartungs-/Init-Hook für den Switch-Zustand. Stellt
 * deterministisch sicher, dass für jeden bekannten Spieler ein Switch-Eintrag
 * existiert (stabile, serialisierbare Form über Snapshot/Reconnect). Die
 * eigentliche Aktivierung ist event-getrieben über die Nachrichten-Ankunft
 * (deliverPayload) — dieser Schritt vollzieht KEINE Wechsel, um keinen zweiten
 * Aktivierungspfad zu schaffen.
 */
export function stationSwitchSystem(w: WorldState): void {
  for (const p of w.players) {
    ensure(w, p.id);
  }
}

/**
 * Setzt den Switch-Zustand aller Spieler zurück (Test-/Match-Reset). Anders als
 * der modul-interne LWW-Guard ist `w.stationSwitch` Teil des serialisierten
 * WorldState; dieser Helfer leert die Map in place, damit ein In-place-Reset
 * (matchReset) den Wechselzustand mit zurücksetzt.
 */
export function resetStationSwitch(w: WorldState): void {
  w.stationSwitch.clear();
}
