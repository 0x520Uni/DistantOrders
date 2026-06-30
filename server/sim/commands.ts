// server/sim/commands.ts
// Command-Modell + generisches Message-Queue-Primitive (ADR-003) + Command-Intake.
//
// Reflektierte/serialisierte Namen sind Vertrag und dürfen NICHT umbenannt werden:
//   Command-Felder: type, player, entity, to, sendTick, version, station, unit
//   ScheduledMessage-Felder: arrivalTick, seq, payload
//
// Die messageQueue ist GENERISCH: ihr payload ist diskriminiert (kind:'command' …),
// damit Phase 2 Reports (kind:'report') ohne Strukturbruch ergänzen kann. Die Queue
// trägt also nicht „Commands", sondern „Messages".
//
// Headless: kein Pixi/Colyseus/DOM/Math.random. Determinismus via monotonem `seq`
// aus dem WorldState (kein PRNG), siehe .claude/rules/typescript-sim.md.

import type { EntityId, PlayerId, ScoutMode, Stockpile, Vec2, WorldState } from './types.js';
import { BUILD_COST, BUILD_TIME_TICKS, COMMS_CONFIG } from './config.js';
// Latenz-Berechnung (E1/DIS-84) über das A2-Routing (DIS-75): Pfadkosten in Ticks
// vom Sender (aktive Station des befehlenden Spielers) zum Command-Ziel. KEINE
// parallele zweite Latenz-Implementierung — `dijkstra` + `edgeCost` werden
// wiederverwendet.
import { dijkstra } from './comms/routing.js';
import { type CommsNode, deriveNodes, edgeCost } from './comms/network.js';
// Type-only Import (kein Runtime-Zyklus): Reports (B2/DIS-78) sind eine additive
// MessagePayload-Variante. `reports.ts` importiert seinerseits `schedule` aus dieser
// Datei — der Zyklus ist rein typseitig und damit unkritisch (ESM erased types).
import type { Report } from './systems/reports.js';
// Intel-Store-Einspeisung (C1/DIS-79): zugestellte Reports werden über den
// GEMEINSAMEN Zustellpfad (`deliverPayload`) in den per-Spieler Intel-Store
// gemerged — KEIN paralleler Pfad. Wert-Import (Runtime), kein Typ-Zyklus.
import { ingestReportForTeamIntoStore } from './intel/intelStore.js';
// Stationswechsel-Mechanik (G1/DIS-87): aktive-Station-Override, Command-Lock und
// Begin/Arrive-Übergänge. Der Switch-Zustand lebt als Daten am WorldState
// (`w.stationSwitch`); diese Datei steuert nur Intake (beginSwitch + Lock) und
// Ankunft (arriveSwitch) über den GEMEINSAMEN Command-Pfad — kein paralleler Pfad.
import {
  activeStationOverride,
  beginSwitch,
  arriveSwitch,
  isCommandLocked,
  releaseSwitchIfPending,
} from './systems/stationSwitch.js';

// --- Command-Union (wörtliche Signatur, DIS-57) -----------------------------

export type Command =
  | { type: 'move'; player: PlayerId; entity: EntityId; to: Vec2; sendTick: number; version: number }
  | {
      type: 'build';
      player: PlayerId;
      station: EntityId;
      unit: 'miningDrone' | 'combatShip' | 'scoutDrone';
      // Modus-Wahl beim Bau (DIS-90/H1): nur für `unit:'scoutDrone'` relevant
      // (perimeter|prospector|contact). Optional/additiv — bestehende build-Commands
      // (miningDrone/combatShip) bleiben unverändert; fehlt das Feld bei einem Scout,
      // greift der Default `'perimeter'`.
      mode?: ScoutMode;
      sendTick: number;
      version: number;
    }
  // Stationswechsel (G1/DIS-87, DIS-A-13 §Stationswechsel): reist mit voller
  // Netz-Latenz zur Zielstation `to`; bei Ankunft wird sie die neue aktive
  // Station. Additiv — bestehende Vertragsnamen unverändert.
  | { type: 'switchStation'; player: PlayerId; to: EntityId; sendTick: number; version: number };

/** Eintrag in der Build-Queue einer Station. */
export interface BuildOrder {
  unit: 'miningDrone' | 'combatShip' | 'scoutDrone';
  remainingTicks: number;
  cost: Stockpile;
  /**
   * Modus der zu bauenden Scout-Drohne (DIS-90/H1). Nur bei `unit:'scoutDrone'`
   * gesetzt — additiv, sodass miningDrone/combatShip-Orders unverändert bleiben.
   */
  mode?: ScoutMode;
}

// --- Generisches Queue-Primitive (ADR-003) ----------------------------------

/**
 * Quittungs-/Fehlersignal eines gerouteten Verkehrsflusses (DIS-76 / DIS-A-36
 * §Ack/Nack). Generischer, UI-loser Rahmen: ein Ack entsteht bei erfolgreicher
 * Zustellung, ein Nack am Ausfallpunkt bei Knotenverlust. `origFrom`/`origDest`
 * verweisen auf den ursprünglichen Verkehrsfluss (Quelle/Senke), den dieses Signal
 * quittiert; `atNode` ist der Knoten, an dem das Signal entstand (Senke beim Ack,
 * Ausfallpunkt beim Nack). Empfänger-Verarbeitung (E2/I1) konsumiert dies später —
 * `deliverPayload` ignoriert ack/nack hier bewusst (kein Spielzustand, keine UI).
 */
export interface CommsSignal {
  /** Ursprünglicher Quell-Knoten des quittierten Verkehrsflusses. */
  origFrom: EntityId;
  /** Ursprünglicher Ziel-Knoten des quittierten Verkehrsflusses. */
  origDest: EntityId;
  /** Knoten, an dem das Signal erzeugt wurde (Senke beim Ack, Ausfallpunkt beim Nack). */
  atNode: EntityId;
}

/**
 * Diskriminierte Nutzlast einer geplanten Nachricht. Phase 1 trägt nur Commands;
 * der `kind`-Diskriminator ist additiv erweiterbar. DIS-76 ergänzt das generische
 * Ack/Nack-Signal (`kind:'ack'|'nack'`). ScheduledMessage selbst bleibt unverändert.
 */
export type MessagePayload =
  | { kind: 'command'; command: Command }
  | { kind: 'ack'; signal: CommsSignal }
  | { kind: 'nack'; signal: CommsSignal }
  | { kind: 'report'; report: Report };

/** Geplante Nachricht in der Min-Heap-/sortierten messageQueue. */
export interface ScheduledMessage {
  arrivalTick: number;
  seq: number;
  payload: MessagePayload;
  // --- Routing-Felder (DIS-75, additiv) -------------------------------------
  // Nur bei latenzbehaftet geroutetem Verkehr gesetzt (Dijkstra/Hop-Routing,
  // DIS-A-36). Direkt eingeplante Nachrichten (Phase-1-Command-Intake, Latenz 0)
  // lassen sie `undefined`; `drainDue` liefert diese weiterhin sofort aus.
  /** Quell-Knoten (Endpunkt/Backbone), an dem die Nachricht startete. */
  from?: EntityId;
  /** End-Ziel-Knoten (Senke), an den zugestellt werden soll. */
  dest?: EntityId;
  /** Nächster-Hop-Knoten, an dessen Ankunft (`arrivalTick`) weitergeroutet wird. */
  nextHop?: EntityId;
  /**
   * Knoten, von dem aus dieser Hop losgeschickt wurde (Abgangsknoten). Bei Verlust
   * des `nextHop` der noch existente, dem Ausfall nächstliegende Knoten, von dem
   * aus ein Nack zurück zum Sender geroutet wird (DIS-76 / DIS-A-36 §Ack/Nack).
   */
  lastHop?: EntityId;
  /** Bisherige Hop-Anzahl (Zyklus-/Pathologie-Zähler, MAX_HOPS-Check in A3). */
  hopCount?: number;
}

/**
 * Ob eine Nachricht latenzbehaftet geroutet wird und noch UNTERWEGS ist
 * (`nextHop` gesetzt und noch nicht am Endziel). Solche Einträge gehören
 * exklusiv dem `messageQueueSystem` (Pipeline-Schritt 6) — der Command-Intake
 * (Schritt 1) lässt sie über `drainDue` liegen, damit on-demand-Routing
 * (DIS-A-36 §Routing) sie Hop für Hop weiterträgt statt sie instant zuzustellen.
 */
export function isRoutedInTransit(m: ScheduledMessage): boolean {
  return m.nextHop !== undefined && m.nextHop !== m.dest;
}

/**
 * Berechnet den Ankunfts-Tick eines ab `sendTick` gesendeten Commands über die
 * ECHTE Netz-Latenz (E1/DIS-84): Pfadkosten in Ticks vom Sender (aktive Station
 * des befehlenden Spielers) zum Command-Ziel, gerechnet über das A2-Routing
 * (DIS-75 `dijkstra` + A1 `edgeCost`). Keine parallele zweite Latenz-Logik.
 *
 *   arrivalTick = sendTick + max(MIN_LATENCY_TICKS, Σ edgeCost entlang des Pfads)
 *
 * Integer/deterministisch (edgeCost = ceil, Tie-Break in `dijkstra` nach
 * EntityId). `MIN_LATENCY_TICKS` greift IMMER → kein Befehl ist instant, selbst
 * Nachbarn nie 0 Ticks. Lässt sich keine Senke/kein Ziel auflösen (z.B. Ziel
 * existiert nicht mehr, Sender hat keine Station), gilt die Mindestlatenz, damit
 * der Command nie im selben Tick zugestellt wird.
 */
export function computeArrival(w: WorldState, sendTick: number, command: Command): number {
  return sendTick + Math.max(COMMS_CONFIG.MIN_LATENCY_TICKS, commandPathCost(w, command));
}

/**
 * Pfadkosten in Ticks vom Sender (aktive Station des befehlenden Spielers) zum
 * Command-Ziel über das A2-Routing. Summiert `edgeCost` entlang des von `dijkstra`
 * gelieferten Knotenpfads. Liefert `0`, wenn kein Pfad existiert oder Sender/Ziel
 * keine Knoten sind — `computeArrival` hebt das über `MIN_LATENCY_TICKS` an.
 */
function commandPathCost(w: WorldState, command: Command): number {
  const from = activeStationOf(w, command.player);
  if (from === null) return 0;
  const to = commandTarget(command);
  const path = dijkstra(w, from, to);
  if (path === null || path.length < 2) return 0;
  const byId = new Map<EntityId, CommsNode>();
  for (const n of deriveNodes(w)) byId.set(n.id, n);
  let cost = 0;
  for (let i = 1; i < path.length; i++) {
    const a = byId.get(path[i - 1]!);
    const b = byId.get(path[i]!);
    if (a === undefined || b === undefined) return 0;
    cost += edgeCost(a, b);
  }
  return cost;
}

/**
 * Die aktive (Sende-)Station eines Spielers — Quelle seiner Commands (E1/DIS-84).
 * Hat der Spieler über einen Stationswechsel (G1/DIS-87) explizit eine aktive
 * Station gewählt (und existiert sie noch), gilt diese. Sonst — solange noch kein
 * Wechsel stattfand — die deterministische Default-Station mit der kleinsten
 * EntityId dieses Owners (identisch zur Report-Senken-Auflösung in reports.ts).
 */
function activeStationOf(w: WorldState, owner: PlayerId): EntityId | null {
  const override = activeStationOverride(w, owner);
  if (override !== null) {
    const e = w.entities.get(override);
    if (e !== undefined && e.kind === 'station' && e.owner === owner) return override;
    // Override zeigt auf eine nicht (mehr) gültige Station → Default-Auflösung.
  }
  let best: EntityId | null = null;
  for (const e of w.entities.values()) {
    if (e.kind !== 'station' || e.owner !== owner) continue;
    if (best === null || e.id < best) best = e.id;
  }
  return best;
}

/**
 * Plant eine Nachricht in `w.messageQueue` ein: sortiertes Einfügen nach
 * (arrivalTick, seq). `seq` ist ein monoton steigender, deterministischer
 * Tie-Break aus `w` (kein PRNG), damit die Reihenfolge bei gleichem arrivalTick
 * stabil und replay-fähig bleibt.
 *
 * Implementiert als Binary-Insert in ein nach (arrivalTick, seq) aufsteigend
 * sortiertes Array — kein Per-Tick-`filter` über das gesamte Array.
 */
export function schedule(
  w: WorldState,
  payload: MessagePayload,
  arrivalTick: number,
): ScheduledMessage {
  const seq = nextSeq(w);
  const msg: ScheduledMessage = { arrivalTick, seq, payload };
  const q = w.messageQueue;
  // Einfügeposition per Binary-Search finden (Array bleibt sortiert).
  let lo = 0;
  let hi = q.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const at = q[mid]!;
    if (at.arrivalTick < arrivalTick || (at.arrivalTick === arrivalTick && at.seq < seq)) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  q.splice(lo, 0, msg);
  return msg;
}

/**
 * Entnimmt fällige Nachrichten (arrivalTick <= tick) in (arrivalTick, seq)-
 * Reihenfolge und gibt deren Payloads zurück. Da die Queue sortiert gehalten wird,
 * liegen die fälligen Einträge am Kopf.
 *
 * Latenzbehaftet geroutete, noch unterwegs befindliche Nachrichten
 * (`isRoutedInTransit`) werden NICHT entnommen — sie bleiben in der Queue und
 * gehören dem `messageQueueSystem` (Schritt 6). Bei reinem Direkt-Verkehr (keine
 * Routing-Felder) bleibt das Verhalten unverändert: alle fälligen Köpfe werden
 * abgeräumt.
 */
export function drainDue(w: WorldState, tick: number): MessagePayload[] {
  const q = w.messageQueue;
  const out: MessagePayload[] = [];
  let i = 0;
  while (i < q.length && q[i]!.arrivalTick <= tick) {
    const m = q[i]!;
    if (isRoutedInTransit(m)) {
      // Unterwegs geroutete Nachricht — überspringen, in der Queue belassen.
      i++;
      continue;
    }
    q.splice(i, 1);
    out.push(m.payload);
  }
  return out;
}

/**
 * Ein zugestelltes Befehls-Fehlersignal (E2/DIS-85): das ursprüngliche Command
 * eines Spielers ging verloren oder wurde abgelehnt (Nack), und die Quittung ist
 * an dessen aktiver Station angekommen. Reiner Wert (kein Spielzustand) — die
 * Transport-/Room-Schicht reicht ihn an den befehlenden Client weiter, der NUR
 * dafür eine dezente Warnung zeigt. **Acks erzeugen KEINE solche Fehlermeldung**
 * (stille Erfolge, DIS-A-12/DIS-A-36 §Ack/Nack).
 */
export interface CommandFailure {
  /** Spieler (Owner), dessen Befehl verloren/abgelehnt wurde — Adressat der Warnung. */
  player: PlayerId;
  /** Knoten, an dem der Verlust/die Ablehnung entstand (Ausfallpunkt, `signal.atNode`). */
  atNode: EntityId;
  /** Ursprüngliches Befehlsziel (`signal.origDest`) — Kontext für die Warnung. */
  target: EntityId;
}

/**
 * Transiente, modul-interne Senke für zugestellte Nack-Quittungen dieses Ticks
 * (E2/DIS-85). Analog zu `lastAppliedVersion`: KEIN Teil des serialisierten
 * WorldState (reines Transport-/Idempotenz-Anliegen). `deliverPayload` füllt sie
 * bei Ankunft eines `nack` an seiner Senke; die Room-Schicht leert sie pro Tick
 * über `drainCommandFailures` und sendet die Warnung an den jeweiligen Client.
 * Acks landen hier NIE (stille Erfolge).
 */
let commandFailures: CommandFailure[] = [];

/**
 * Entnimmt die in diesem Tick zugestellten Befehls-Fehlersignale (Nack/Verlust)
 * und leert die Senke. Von der Room-Schicht (MatchRoom) nach `runTick` aufgerufen,
 * um die Warnung an den jeweiligen befehlenden Client weiterzureichen. Headless —
 * kein Colyseus/DOM-Bezug hier.
 */
export function drainCommandFailures(): CommandFailure[] {
  if (commandFailures.length === 0) return [];
  const out = commandFailures;
  commandFailures = [];
  return out;
}

/**
 * Owner der Station, an der eine Nack-Quittung ankommt (`signal.origFrom`). Der
 * ursprüngliche Befehl wurde von der aktiven Station genau dieses Spielers
 * gesendet (`computeArrival`/`activeStationOf`), also ist deren Owner der Adressat
 * der Warnung. Existiert die Station zur Zustellzeit nicht mehr (oder ist kein
 * eigentümerbehaftetes Entity), ist kein Adressat auflösbar → null (still
 * verwerfen).
 */
function failureRecipient(w: WorldState, originStation: EntityId): PlayerId | null {
  const e = w.entities.get(originStation);
  if (e === undefined || !('owner' in e)) return null;
  return e.owner;
}

/**
 * Wendet eine zugestellte Nachricht-Payload an (Command-Anwendung mit
 * Last-Write-Wins-Guard). Gemeinsamer Zustellungspfad für Direkt-Verkehr
 * (Schritt 1) und latenzbehaftet geroutete Hop-Zustellung (Schritt 6) — KEIN
 * paralleler Pfad. Andere Payload-Arten (Phase-2-Reports) werden hier ignoriert.
 *
 * Ack/Nack-Quittungen (DIS-76): ein zugestelltes `ack` bleibt OHNE Wirkung
 * (stiller Erfolg — keine UI, kein Spielzustand). Ein zugestelltes `nack`
 * (E2/DIS-85) wird als `CommandFailure` für den befehlenden Spieler gesammelt,
 * damit die Room-Schicht ihm eine dezente Warnung schickt.
 */
export function deliverPayload(w: WorldState, payload: MessagePayload): void {
  if (payload.kind === 'ack') return; // stiller Erfolg — keine UI, kein Spielzustand.
  if (payload.kind === 'nack') {
    // Verlust/Ablehnung des ursprünglichen Befehls ist an seiner Quell-Station
    // angekommen (`origFrom`). Adressat der Warnung = Owner dieser Station.
    const player = failureRecipient(w, payload.signal.origFrom);
    if (player !== null) {
      commandFailures.push({
        player,
        atNode: payload.signal.atNode,
        target: payload.signal.origDest,
      });
    }
    return;
  }
  if (payload.kind === 'report') {
    // ZUGESTELLTER Report (C1/DIS-79): in den per-Spieler Intel-Store mergen.
    // Der Spieler ist der OWNER der beobachtenden (meldenden) Einheit `senderId` —
    // der Report wurde zur aktiven Station genau dieses Owners geroutet
    // (reports.ts `activeStationOf(w, observer.owner)`). Existiert die meldende
    // Einheit zur Zustellzeit nicht mehr, ist kein Owner auflösbar → still
    // verwerfen (kein Ort, an den die Intel gehört). Anti-Cheat-Grenze: der Store
    // wird AUSSCHLIESSLICH aus hier zugestellten Reports gefüllt.
    const sender = w.entities.get(payload.report.senderId);
    if (sender === undefined || sender.kind === 'asteroid') return;
    // Team-Multicast (DIS-A-41 §Teams): der Report fließt in den Store-Slice JEDES
    // Teammitglieds des beobachtenden Owners — jeder Spieler hat seine eigene
    // verzögerte Ansicht. Befehle bleiben pro Spieler.
    ingestReportForTeamIntoStore(w, sender.owner, payload.report);
    return;
  }
  if (payload.kind !== 'command') return;
  const command = payload.command;
  const key = `${command.player}:${commandTarget(command)}`;
  const last = lastAppliedVersion.get(key);
  if (last !== undefined && command.version <= last) {
    // LWW: veralteter/duplizierter Command — verwerfen.
    // ABER (F-007): ein verworfener switchStation-Command würde sonst seinen beim
    // Intake (`beginSwitch`) gesetzten Command-Lock NIE lösen — `arriveSwitch` läuft
    // nur über den nicht-verworfenen Pfad → Dauer-Lock, der Spieler bliebe für immer
    // befehlsgesperrt. Den ausstehenden Wechsel daher hier auflösen, sofern er genau
    // zu diesem (verworfenen) Ziel gehört; ein zwischenzeitlich neu gestarteter
    // Wechsel zu einem ANDEREN Ziel bleibt unangetastet.
    if (command.type === 'switchStation') {
      releaseSwitchIfPending(w, command.player, command.to);
    }
    return;
  }
  lastAppliedVersion.set(key, command.version);
  applyCommand(w, command);
}

// --- Command-Intake + Last-Write-Wins-Guard (DIS-57 F4) ---------------------

/**
 * Zuletzt angewandte Command-Version pro (player, entity). Modul-intern, da rein
 * idempotenz-/ordnungsbezogen (kein Spielzustand, nicht serialisiert). Key:
 * `${player}:${entity}`. Ein eintreffender Command mit version <= der zuletzt
 * angewandten für dasselbe Paar wird verworfen (späte alte Befehle überschreiben
 * keine neueren).
 */
const lastAppliedVersion = new Map<string, number>();

/** Ziel-Entity eines Commands (move → entity, build → station, switchStation → to). */
function commandTarget(c: Command): EntityId {
  if (c.type === 'move') return c.entity;
  if (c.type === 'build') return c.station;
  return c.to; // switchStation → Zielstation
}

/**
 * Schritt 1 der Pipeline: Spieler-Commands aus `w.commands` über die generische
 * Queue einplanen (arrivalTick = computeArrival), dann alle fälligen Nachrichten
 * entnehmen und anwenden. Der LWW-Guard verwirft veraltete Commands pro
 * (player, entity).
 */
export function applyCommands(w: WorldState): void {
  // 1) Eingehende Spieler-Commands dieses Ticks in die Queue einplanen.
  if (w.commands.length > 0) {
    for (const command of w.commands) {
      // Command-Lock (G1/DIS-87, DIS-A-13 §Stationswechsel): läuft für den
      // Spieler gerade ein Wechsel, sind NEUE Befehle gesperrt — die bewusst
      // riskante, „blinde" Commitment-Phase. Der switchStation-Befehl selbst ist
      // ausgenommen (er löst den Wechsel aus; ein neuer Switch während eines
      // laufenden würde aber ebenfalls gesperrt, da `pending` gesetzt ist).
      if (isCommandLocked(w, command.player)) continue;

      const arrivalTick = computeArrival(w, command.sendTick, command);
      // switchStation reist mit voller Netz-Latenz zur Zielstation und löst SOFORT
      // (beim Absenden) die Befehls-Sperre aus — sie gilt für die gesamte
      // Transitphase, nicht erst ab Ankunft (DIS-A-13: „während ein Wechsel läuft").
      if (command.type === 'switchStation') {
        beginSwitch(w, command.player, command.to, arrivalTick);
      }
      schedule(w, { kind: 'command', command }, arrivalTick);
    }
    w.commands.length = 0;
  }

  // 2) Fällige (nicht-geroutete) Nachrichten entnehmen und anwenden.
  const due = drainDue(w, w.tick);
  for (const payload of due) {
    deliverPayload(w, payload);
  }
}

/**
 * Wendet einen einzelnen Command auf den WorldState an. Phase 1: setzt
 * Bewegungsziele bzw. reiht Build-Orders ein, soweit die Ziel-Entity existiert.
 * Spätere Tickets (T7–T11) verfeinern Orders/Produktion; hier nur minimale,
 * nicht-parallele Anwendung.
 */
function applyCommand(w: WorldState, command: Command): void {
  if (command.type === 'move') {
    const e = w.entities.get(command.entity);
    if (e && e.kind === 'combatShip') {
      e.moveTarget = { x: command.to.x, y: command.to.y };
    }
    return;
  }
  if (command.type === 'switchStation') {
    // Stationswechsel angekommen (Erfolgspfad, G1/DIS-87): die Zielstation wird die
    // neue aktive Station, der Command-Lock wird aufgehoben. Failure-Handling
    // (Ziel zerstört) ist G2/DIS-88 und bewusst NICHT hier.
    arriveSwitch(w, command.player, command.to);
    return;
  }
  // command.type === 'build'
  const s = w.entities.get(command.station);
  if (!s || s.kind !== 'station') return;
  const cost: Stockpile = { iron: BUILD_COST[command.unit].iron };
  // Nur einreihen, wenn das Lager die Eisenkosten deckt; sonst stillschweigend
  // verwerfen (kein Bau, kein Abzug).
  if (s.store.iron < cost.iron) return;
  s.store.iron -= cost.iron;
  const order: BuildOrder = {
    unit: command.unit,
    remainingTicks: BUILD_TIME_TICKS[command.unit],
    cost,
  };
  // Modus-Wahl beim Bau einer Scout-Drohne (DIS-90/H1): Default `'perimeter'`,
  // wenn der Command keinen Modus mitführt. Für andere Units bleibt das Feld weg.
  if (command.unit === 'scoutDrone') {
    order.mode = command.mode ?? 'perimeter';
  }
  s.queue.push(order);
}

/**
 * Setzt den modul-internen LWW-Zustand zurück. Für Test-Isolation und
 * Match-/Replay-Reset gedacht (der Guard-Zustand ist nicht Teil des
 * serialisierten WorldState).
 */
export function resetCommandIntake(): void {
  lastAppliedVersion.clear();
  commandFailures = [];
}

// --- Determinismus-Helfer ---------------------------------------------------

/**
 * Monoton steigender Sequenz-Tiebreak für die Queue. Lebt als Feld auf `w`
 * (deterministisch, kein PRNG, serialisierbar). Initialisiert lazy, damit
 * bestehende WorldState-Objekte ohne das Feld weiter funktionieren.
 */
function nextSeq(w: WorldState): number {
  const cur = w.msgSeq ?? 0;
  w.msgSeq = cur + 1;
  return cur;
}
