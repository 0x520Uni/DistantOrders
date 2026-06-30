// server/sim/intel/intelStore.ts
// Player-Intel-State-Store + feldweises Last-Write-Wins (C1/DIS-79, KB DIS-A-41).
//
// DREI INTEL-EBENEN (DIS-A-41 §Drei Ebenen): Diese Datei ist die MITTLERE Ebene —
// der **Player-Intel-State** (Server, pro Spieler): der gemergte „letzte bekannte"
// Zustand pro Entität, gespeist NUR aus ZUGESTELLTEN Reports. Das ist die
// ANTI-CHEAT-GRENZE: der Server merkt sich pro Spieler nur, was über das Netz
// tatsächlich angekommen ist — nie Information, die noch unterwegs (oder verloren)
// ist. Die unterste Ebene (lokaler Sensor-State, Echtzeit) und die oberste
// (Client-Replay-Puffer) liegen außerhalb dieses Moduls.
//
// FELDWEISES LWW NACH ABSENDE-TICK (DIS-A-41): Jeder Report trägt `timestamp` =
// Sim-Tick, in dem das Ereignis beobachtet wurde (= Absende-Tick). Beim Merge
// überschreibt ein Report NUR Felder, deren bisher gemerkter Stand ÄLTER (kleinerer
// timestamp) ist. Ein später eintreffender ALTER Report (kleinerer/gleicher
// timestamp als der gemerkte Stand) überschreibt NICHTS. KEIN History-Array — nur
// der eine gemergte letzte bekannte Zustand pro Entität bleibt erhalten.
//
// DETERMINISMUS (.claude/rules/typescript-sim.md): reiner Vergleich nach `timestamp`
// (Integer-Tick), kein PRNG, kein Math.random/Date.now. Map-Iteration (falls je
// nötig) in stabiler Insertion-Order. Der Store ist modul-internes Sim-State analog
// zum Command-LWW-Guard (`resetCommandIntake` in commands.ts) — nicht Teil des
// serialisierten WorldState, dafür über `resetIntel()` reset-bar (Test-Isolation +
// Match-/Replay-Reset).

import type { EntityId, EntityKind, PlayerId, TeamId, Vec2, WorldState } from '../types.js';
import type { Report } from '../systems/reports.js';

/**
 * Der gemergte „letzte bekannte" Zustand EINER Entität aus Sicht EINES Spielers.
 * KEIN History-Array — nur dieser eine Stand. Jedes inhaltliche Feld trägt den
 * Absende-Tick (`*T`), aus dem sein aktueller Wert stammt, damit ein neuer Report
 * feldweise per LWW entscheiden kann, ob er das Feld überschreiben darf.
 *
 *  - `pos`/`posT`     : zuletzt bekannte Position + deren Absende-Tick. `posT` ist
 *                       zugleich das Age-Tracking (Age = currentTick - posT, treibt
 *                       die Darstellungs-Age-Buckets, DIS-A-41 §Altern & Vergessen).
 *  - `vel`/`velT`     : zuletzt bekannte Geschwindigkeit + deren Absende-Tick.
 *  - `heading`/`headingT` : zuletzt bekannte Bewegungsrichtung (Radiant) + Tick.
 *  - `hp`/`hpT`       : zuletzt bekannte Trefferpunkte + Tick.
 *  - `lastEventType`/`lastEventT` : zuletzt verarbeiteter Ereignistyp + Tick.
 *  - `destroyed`      : true, sobald ein `destroyed`-Report die Existenz beendet hat
 *                       (markiert „existiert nicht mehr"; bleibt sticky).
 *  - `destroyedT`     : Absende-Tick des Existenzendes (undefined, solange am Leben).
 */
export interface IntelEntry {
  entityId: EntityId;
  /**
   * STATISCHE Identität der beobachteten Einheit (F-011): aus dem Erst-Kontakt-Report
   * übernommen und danach unveränderlich. Erlaubt der Projektion, den Feind-„Geist" aus
   * DIESEM Eintrag zu rendern, ohne die Live-Entity nachzuschlagen — sonst verschwände
   * ein getöteter Feind sofort (Null-Verzögerung), bevor der `destroyed`-Report ankommt.
   */
  kind: EntityKind;
  owner: PlayerId | null;
  team: TeamId | null;
  pos: Vec2;
  posT: number;
  vel: Vec2;
  velT: number;
  heading: number;
  headingT: number;
  hp: number;
  hpT: number;
  lastEventType: Report['eventType'];
  lastEventT: number;
  destroyed: boolean;
  destroyedT?: number;
}

/** Pro Spieler ein Eintrag je beobachteter Entität. */
export type PlayerIntel = Map<EntityId, IntelEntry>;

/** Der gesamte Intel-Store: Map<PlayerId, Map<EntityId, IntelEntry>>. */
export type IntelStore = Map<PlayerId, PlayerIntel>;

/**
 * Modul-interner Intel-Store (analog zum Command-LWW-Guard `lastAppliedVersion`):
 * nicht Teil des serialisierten WorldState, rein server-seitige Anti-Cheat-Grenze.
 * Über `resetIntel()` zurücksetzbar (Test-Isolation + Match-/Replay-Reset).
 */
const store: IntelStore = new Map<PlayerId, PlayerIntel>();

/** Der per-Spieler Intel-Store (read-only Nutzung; befüllt nur via `ingestReport`). */
export function getIntelStore(): IntelStore {
  return store;
}

/** Der Intel-Stand eines Spielers (oder `undefined`, wenn er noch nichts erfuhr). */
export function getPlayerIntel(playerId: PlayerId): PlayerIntel | undefined {
  return store.get(playerId);
}

/**
 * Setzt den modul-internen Intel-Store vollständig zurück. Für Test-Isolation und
 * Match-/Replay-Reset (analog `resetCommandIntake`/`resetReports`).
 */
export function resetIntel(): void {
  store.clear();
}

/** Lazy-Hol-/Anlege-Helfer für den Eintrag eines Spielers. */
function playerIntelFor(playerId: PlayerId): PlayerIntel {
  let pi = store.get(playerId);
  if (pi === undefined) {
    pi = new Map<EntityId, IntelEntry>();
    store.set(playerId, pi);
  }
  return pi;
}

/**
 * Speist EINEN zugestellten Report in den Intel-Store EINES Spielers ein
 * (feldweises Last-Write-Wins nach `report.timestamp` = Absende-Tick).
 *
 * Erst-Kontakt: existiert noch kein Eintrag für die Entität, wird er komplett aus
 * dem Report angelegt (alle `*T` = report.timestamp).
 *
 * Folge-Reports: jedes Feld wird NUR überschrieben, wenn der Report NEUER ist als
 * der bisher gemerkte Stand DIESES Feldes (`report.timestamp > entry.<feld>T`). Ein
 * später eintreffender ALTER Report (timestamp <= gemerkter Feld-Tick) lässt das
 * Feld unverändert — späte alte Reports überschreiben nie neuere (DIS-A-41). Da im
 * aktuellen Modell alle Felder eines Reports denselben `timestamp` tragen, ist das
 * Verhalten feldweise konsistent; die feldweisen `*T` sind dennoch getrennt geführt,
 * damit künftige Teil-Reports (einzelne Felder) korrekt mergen.
 *
 * `eventType:'destroyed'` markiert die Existenz als beendet (`destroyed = true`,
 * sticky) — wieder nur, wenn der `destroyed`-Report neuer ist als das bisherige
 * Existenz-Ende. KEIN History-Array; nur der gemergte Stand bleibt.
 */
export function ingestReport(store_: IntelStore, playerId: PlayerId, report: Report): void {
  // Der exportierte Helfer arbeitet auf dem übergebenen Store, damit Tests einen
  // eigenen Store injizieren können; deliverPayload reicht den Modul-Store herein.
  let pi = store_.get(playerId);
  if (pi === undefined) {
    pi = new Map<EntityId, IntelEntry>();
    store_.set(playerId, pi);
  }

  const t = report.timestamp;
  const existing = pi.get(report.entityId);

  if (existing === undefined) {
    // Erst-Kontakt: kompletten Eintrag aus dem Report anlegen. Die statische Identität
    // (kind/owner/team, F-011) MUSS vorhanden sein, um später den Geist ohne Live-Entity
    // zu rendern. Erst-Kontakt-Reports (contact/update/hit/lost) tragen sie immer
    // (Live-Target vorhanden); ein `destroyed`-Report wird nie Erst-Kontakt (prevHp-Filter
    // in reports.ts). Fehlt sie ausnahmsweise, den Eintrag NICHT anlegen — kein halber
    // Eintrag ohne Identität; der nächste reguläre Report trägt sie nach.
    if (report.kind === undefined) return;
    pi.set(report.entityId, {
      entityId: report.entityId,
      kind: report.kind,
      owner: report.owner ?? null,
      team: report.team ?? null,
      pos: { x: report.pos.x, y: report.pos.y },
      posT: t,
      vel: { x: report.vel.x, y: report.vel.y },
      velT: t,
      heading: report.heading,
      headingT: t,
      hp: report.hp,
      hpT: t,
      lastEventType: report.eventType,
      lastEventT: t,
      destroyed: report.eventType === 'destroyed',
      destroyedT: report.eventType === 'destroyed' ? t : undefined,
    });
    return;
  }

  // F-013: ein `destroyed`-Report trägt KEINE belastbare Position/Geschwindigkeit
  // (reports.ts sendet {0,0}, da die Entity bereits weg ist). Er darf den zuletzt
  // bekannten Standort daher NICHT per LWW überschreiben — sonst „teleportiert" der
  // letzte bekannte Ort auf die Kartenmitte. Die eigentliche Information trägt das
  // `destroyed`-Flag (unten); pos/vel bleiben auf dem letzten echten Stand stehen.
  const isDestroyed = report.eventType === 'destroyed';

  // Feldweises LWW: ein Feld nur überschreiben, wenn der Report NEUER ist als der
  // bisher gemerkte Stand DIESES Feldes. Späte alte Reports überschreiben nichts.
  if (!isDestroyed && t > existing.posT) {
    existing.pos = { x: report.pos.x, y: report.pos.y };
    existing.posT = t;
  }
  if (!isDestroyed && t > existing.velT) {
    existing.vel = { x: report.vel.x, y: report.vel.y };
    existing.velT = t;
  }
  if (t > existing.headingT) {
    existing.heading = report.heading;
    existing.headingT = t;
  }
  if (t > existing.hpT) {
    existing.hp = report.hp;
    existing.hpT = t;
  }
  if (t > existing.lastEventT) {
    existing.lastEventType = report.eventType;
    existing.lastEventT = t;
  }

  // `destroyed` markiert die Existenz als beendet — sticky, aber nur durch einen
  // Report gesetzt, der neuer ist als ein bereits gemerktes Existenz-Ende.
  if (report.eventType === 'destroyed') {
    if (existing.destroyedT === undefined || t > existing.destroyedT) {
      existing.destroyed = true;
      existing.destroyedT = t;
    }
  }
}

/**
 * Bequemer Einspeisungs-Pfad in den MODUL-internen Store (von `deliverPayload`
 * genutzt). Delegiert an `ingestReport` mit dem Modul-Store — KEIN paralleler
 * Merge-Pfad.
 */
export function ingestReportIntoStore(playerId: PlayerId, report: Report): void {
  ingestReport(store, playerId, report);
}

/**
 * Team-Multicast (DIS-A-41 §Teams): ein zugestellter Report einer Fraktionseinheit
 * wird in den Store-Slice JEDES Teammitglieds eingespeist — jeder Spieler hat seinen
 * EIGENEN Slice und sieht seine eigene verzögerte Ansicht (Age = currentTick - posT
 * je Spieler). Befehle bleiben pro Spieler (hier nicht berührt).
 *
 * Das Team wird aus `w.players` über das Team des beobachtenden Owners aufgelöst.
 * Ist der Owner keinem Team in `w.players` zugeordnet (z.B. in isolierten Unit-Tests
 * ohne `players`-Aufstellung), fällt der Pfad auf den reinen Owner-Ingest zurück —
 * so bleibt der Single-Player-/Test-Pfad unverändert. Iteration ID-sortiert
 * (deterministisch, .claude/rules/typescript-sim.md).
 */
export function ingestReportForTeam(
  store_: IntelStore,
  w: WorldState,
  observerOwner: PlayerId,
  report: Report,
): void {
  let team: TeamId | undefined;
  for (const p of w.players) {
    if (p.id === observerOwner) {
      team = p.team;
      break;
    }
  }

  if (team === undefined) {
    // Keine Team-Zuordnung bekannt → nur der Owner erfährt den Report.
    ingestReport(store_, observerOwner, report);
    return;
  }

  const members = w.players
    .filter((p) => p.team === team)
    .map((p) => p.id)
    .sort((a, b) => a - b);
  for (const memberId of members) {
    ingestReport(store_, memberId, report);
  }
}

/**
 * Modul-Store-Variante von `ingestReportForTeam` (von `deliverPayload` genutzt).
 * Fan-out eines zugestellten Reports an den Store-Slice jedes Teammitglieds des
 * beobachtenden Owners. KEIN paralleler Merge-Pfad — delegiert an
 * `ingestReportForTeam` mit dem Modul-Store.
 */
export function ingestReportForTeamIntoStore(
  w: WorldState,
  observerOwner: PlayerId,
  report: Report,
): void {
  ingestReportForTeam(store, w, observerOwner, report);
}

/**
 * Stationswechsel-Wissens-Migration (G3/DIS-89, KB DIS-A-41 §Stationswechsel).
 *
 * Der Intel-Store hängt am SPIELER, nicht an der Station (`Map<PlayerId, …>`): beim
 * Wechsel wird er NIE zurückgesetzt — das bisherige Wissen des Spielers zieht
 * automatisch mit. Diese Funktion ergänzt den ZWEITEN Teil der Migration: Reports,
 * die zur Wechselzeit noch UNTERWEGS zur (alten) aktiven Station `fromStation` sind
 * (oder dort terminal ankommen würden), werden auf die NEUE aktive Station
 * `toStation` umgeroutet — kein Report-Verlust durch den Wechsel selbst.
 *
 * Vorgehen (kein paralleler Zustellpfad — nur das Routing-ZIEL wird angepasst): die
 * sortierte `messageQueue` in stabiler Reihenfolge durchgehen und jede `report`-
 * Nachricht, deren Routing-Senke `dest === fromStation` ist UND deren meldende
 * Einheit (`senderId`) demselben `player` gehört, auf `dest = toStation` umsetzen.
 *  - In-Transit-Nachrichten (`nextHop !== dest`) zielen beim nächsten on-demand
 *    Re-Route (`messageQueueSystem`, Schritt 6) automatisch auf das neue `dest`.
 *  - Terminal an die alte Station gerichtete Nachrichten (`nextHop === fromStation`)
 *    werden durch das geänderte `dest` wieder „in transit" (`nextHop !== dest`) und
 *    laufen beim nächsten Hop zur neuen aktiven Station weiter — exakt der bestehende
 *    Onward-Routing-Pfad, KEIN neuer Mechanismus.
 *
 * Konsistent mit Team-Multicast (C2): die Migration filtert nach dem OWNER der
 * meldenden Einheit (wie `deliverPayload`/`ingestReportForTeamIntoStore`), sodass
 * nur die Reports DIESES Spielers umgeleitet werden; die per-Spieler-Store-Slices
 * der Teamkollegen bleiben unberührt (sie laufen über ihre eigene aktive Station).
 *
 * Determinismus (.claude/rules/typescript-sim.md): reine, ID-/seq-stabile Iteration
 * über die bereits sortierte Queue, kein PRNG, kein `Math.random`/`Date.now`. Die
 * Ankunftszeit (`arrivalTick`/`seq`) bleibt unangetastet — nur das Ziel ändert sich.
 * No-op, wenn `fromStation === toStation` (Wechsel auf dieselbe Station).
 */
export function rerouteReports(
  w: WorldState,
  player: PlayerId,
  fromStation: EntityId,
  toStation: EntityId,
): void {
  if (fromStation === toStation) return;
  for (const m of w.messageQueue) {
    if (m.payload.kind !== 'report') continue;
    if (m.dest !== fromStation) continue;
    // Nur Reports DIESES Spielers migrieren: Owner der meldenden Einheit muss der
    // wechselnde Spieler sein (analog zur Owner-Auflösung in deliverPayload).
    const sender = w.entities.get(m.payload.report.senderId);
    if (sender === undefined || !('owner' in sender) || sender.owner !== player) continue;
    m.dest = toStation;
  }
}
