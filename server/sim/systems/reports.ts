// server/sim/systems/reports.ts
// Pipeline-Schritt 7 (Report-Anteil, B2/DIS-78). Läuft NACH dem Sensor-Update
// (`sensorSystem`, B1/DIS-77) im selben Schritt 7 — definierte Reihenfolge
// sensors→reports. Aus den lokalen Sensor-Übergängen (Echtzeit-Wahrheit, DIS-A-41
// §Drei Ebenen) entstehen Reports, die mit Netz-Latenz (A2-Routing, DIS-A-36)
// Richtung aktive Station des beobachtenden Spielers eingespeist werden — NICHT
// instant. HIER kein LWW-Merge / Intel-Store (das ist C1/DIS-79); nur Report→Queue.
//
// Drei Intel-Ebenen (DIS-A-41): diese Datei produziert den verzögerten Report-Strom
// aus der untersten Ebene (lokaler Sensor-State). Der Player-Intel-State (LWW) und
// der Client-Replay-Puffer sind spätere Tickets.
//
// Reports: wer, wann, was (DIS-A-41 §Reports):
//   - WER: jede sensorfähige Einheit aus ihrer lokalen Kontaktliste. Sehen MEHRERE
//     denselben Kontakt, meldet bei `OBSERVER_STRATEGY='nearest'` nur der nächste
//     (stabiler Tie-Break: kleinste Beobachter-EntityId) — verhindert n-fache Dopplung.
//   - WANN: Ereignisse `contact` (neu), `lost` (Kontakt verloren), `destroyed`
//     (Ziel zwischen Sichtungen verschwunden), `hit` (beobachtbarer hp-Verlust);
//     laufender Strom `update` alle `REPORT_RATE_TICKS`, solange in Sicht.
//   - WAS: `{ senderId, timestamp, entityId, pos, vel, heading, hp, eventType }` —
//     `pos`/`vel`/`heading` IMMER dabei (Interpolations-Futter). KEIN `reportId`.
//
// Determinismus (.claude/rules/typescript-sim.md): Beobachter/Kontakte nach
// EntityId sortiert iteriert, Beobachterauswahl `nearest` mit ID-Tie-Break, kein
// PRNG/Math.random. `heading` aus `vel` (atan2) — reine Arithmetik.

import type { Entity, EntityId, EntityKind, PlayerId, TeamId, Vec2, WorldState } from '../types.js';
import { INTEL_CONFIG } from '../config.js';
import { schedule } from '../commands.js';
import { sendRouted } from '../comms/routing.js';
import { nodeExists } from '../comms/network.js';
import { activeStationOverride } from './stationSwitch.js';

/** Berichtbarer Ereignistyp (DIS-A-41 §Reports). */
export type ReportEventType = 'contact' | 'lost' | 'hit' | 'destroyed' | 'update';

/**
 * Report-Payload exakt nach DIS-A-41 §Reports. `pos`/`vel`/`heading` sind IMMER
 * gesetzt (Futter für die weiche Client-Interpolation). KEIN `reportId`.
 *  - `senderId`  : meldende (beobachtende) Einheit.
 *  - `timestamp` : Sim-Tick, in dem das Ereignis auftrat (Absende-Zeitstempel für
 *                  den späteren feldweisen LWW-Merge in C1).
 *  - `entityId`  : die beobachtete (gemeldete) Entität.
 *  - `pos`/`vel` : zuletzt beobachtete Position/Geschwindigkeit der Entität.
 *  - `heading`   : Bewegungsrichtung in Radiant (atan2(vel.y, vel.x)).
 *  - `hp`        : zuletzt beobachtete Trefferpunkte (oder 0 bei `destroyed`).
 *  - `kind`/`owner`/`team` : STATISCHE Identität der beobachteten Einheit (F-011).
 *    Erlaubt dem Player-Intel-Store, einen Feind-„Geist" aus dem gemergten Stand zu
 *    rendern, OHNE die Live-Entity zu brauchen — sonst verschwände ein getöteter Feind
 *    sofort (Null-Verzögerung, Bruch der Informationsverzögerung). Bei `destroyed`
 *    (Entity bereits entfernt) NICHT gesetzt; der Store-Eintrag trägt die Identität
 *    bereits aus dem früheren Erst-Kontakt-Report.
 */
export interface Report {
  senderId: EntityId;
  timestamp: number;
  entityId: EntityId;
  pos: Vec2;
  vel: Vec2;
  heading: number;
  hp: number;
  eventType: ReportEventType;
  kind?: EntityKind;
  owner?: PlayerId | null;
  team?: TeamId;
}

/** Beobachter-fähige Entity (eigene lokale Sensorliste). */
type Observer = Extract<Entity, { kind: 'station' | 'miningDrone' | 'combatShip' | 'scoutDrone' }>;

// scoutDrone als Beobachter aufgenommen (DIS-91/H2): der Contact-Scout fährt Feinde
// an, damit die bestehende Sensor→Report-Kette bei Sichtkontakt einen `contact`-Report
// erzeugt. Die Scout-Drohne ist KEIN eigener Comms-Knoten (wie miningDrone) → ihre
// Reports klinken über die aktive (Heimat-)Station ihres Owners ein (siehe `nodeExists`-
// Pfad unten). Kein paralleler Report-Pfad — Scouts laufen durch DIESELBE Logik.
function isObserver(e: Entity): e is Observer {
  return (
    e.kind === 'station' ||
    e.kind === 'miningDrone' ||
    e.kind === 'combatShip' ||
    e.kind === 'scoutDrone'
  );
}

/** hp einer Entity oder `undefined`, wenn sie keine hp trägt (Asteroid). */
function hpOf(e: Entity): number | undefined {
  return e.kind === 'asteroid' ? undefined : e.hp;
}

/** team einer Entity oder `undefined` (Asteroiden sind teamlos/neutral). */
function teamOf(e: Entity): number | undefined {
  return e.kind === 'asteroid' ? undefined : e.team;
}

/** owner einer Entity oder `null` (Asteroiden sind besitzerlos/neutral). */
function ownerOf(e: Entity): PlayerId | null {
  return 'owner' in e ? e.owner : null;
}

/** Bewegungsrichtung aus dem Geschwindigkeitsvektor (Radiant). */
function headingOf(vel: Vec2): number {
  return Math.atan2(vel.y, vel.x);
}

/** Quadrierte Distanz (kein sqrt für reine Vergleiche). */
function distSq(a: Vec2, b: Vec2): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return dx * dx + dy * dy;
}

/**
 * Zuletzt von einem Beobachter gesehene hp je (Beobachter, Kontakt) — modul-intern,
 * NICHT serialisierter WorldState (rein für die `hit`-Erkennung zwischen Ticks).
 * Key: `${observerId}:${contactId}`. `resetReports()` leert ihn (Test-/Match-Reset).
 */
const lastSeenHp = new Map<string, number>();

function hpKey(observer: EntityId, contact: EntityId): string {
  return `${observer}:${contact}`;
}

/**
 * Setzt den modul-internen Report-Zustand zurück (hp-Tracking für `hit`). Für
 * Test-Isolation und Match-/Replay-Reset — der Zustand ist nicht Teil des
 * serialisierten WorldState.
 */
export function resetReports(): void {
  lastSeenHp.clear();
}

/**
 * Test-/Diagnose-Helfer: aktuelle Anzahl der hp-Tracking-Einträge. Dient dem Nachweis
 * der F-021-Reclamation (verwaiste Beobachter-Keys werden zurückgefordert). Kein
 * Spielzustand; nicht serialisiert.
 */
export function lastSeenHpSize(): number {
  return lastSeenHp.size;
}

/**
 * Die aktive Station eines Spielers (Routing-Senke seiner Reports). Hat der Spieler
 * über einen Stationswechsel (G1/DIS-87) explizit eine aktive Station gewählt (und
 * existiert sie noch), gilt diese — so laufen seine Reports konsistent mit seinen
 * Commands zur neuen aktiven Station. Sonst die deterministische Default-Station
 * mit der kleinsten EntityId dieses Owners (identisch zur Auflösung in commands.ts).
 */
function activeStationOf(w: WorldState, owner: PlayerId): EntityId | null {
  const override = activeStationOverride(w, owner);
  if (override !== null) {
    const e = w.entities.get(override);
    if (e !== undefined && e.kind === 'station' && e.owner === owner) return override;
  }
  let best: EntityId | null = null;
  for (const e of w.entities.values()) {
    if (e.kind !== 'station' || e.owner !== owner) continue;
    if (best === null || e.id < best) best = e.id;
  }
  return best;
}

/** Ein zur Meldung anstehender Report-Kandidat (vor der `nearest`-Auswahl). */
interface Candidate {
  observer: Observer;
  contactId: EntityId;
  eventType: ReportEventType;
  /** Position der beobachteten Entität (für die nearest-Distanz + Payload). */
  pos: Vec2;
  vel: Vec2;
  hp: number;
  /** Quadrierte Distanz Beobachter↔Kontakt (nearest-Auswahl). */
  distSq: number;
  /**
   * Statische Identität der beobachteten Einheit (F-011). Bei `destroyed` unbekannt
   * (Entity bereits weg) → `undefined`; der Store-Eintrag trägt sie dann schon.
   */
  kind?: EntityKind;
  owner?: PlayerId | null;
  team?: TeamId;
}

/**
 * Schritt 7 (Report-Anteil): erzeugt aus den lokalen Sensor-Übergängen Reports und
 * speist sie mit Netz-Latenz zur aktiven Station des jeweiligen Beobachter-Spielers
 * ein. Läuft NACH `sensorSystem` im selben Tick (Reihenfolge sensors→reports).
 *
 * Ablauf:
 *  1. Beobachter ID-sortiert iterieren; je Beobachter aus seiner Kontaktliste die
 *     Ereignis-Kandidaten ableiten (contact/update/hit) sowie aus `sensors.lost`
 *     die lost/destroyed-Kandidaten. NUR fremde Kontakte (anderes Team) — eigene
 *     Einheiten und neutrale Asteroiden sind keine Intel.
 *  2. `OBSERVER_STRATEGY='nearest'`: je (Beobachter-Owner, Kontakt) nur den nächsten
 *     Beobachter behalten (Tie-Break kleinste Beobachter-EntityId).
 *  3. Die verbleibenden Reports via `sendRouted` (A2-Routing) zur aktiven Station
 *     des Beobachter-Owners einplanen — Ankunft = jetzt + Pfadkosten (NICHT instant).
 */
export function reportSystem(w: WorldState): void {
  // Stabiler, ID-sortierter Beobachter-Schnappschuss (insertion-order-frei).
  const observers: Observer[] = Array.from(w.entities.values())
    .filter(isObserver)
    .sort((a, b) => a.id - b.id);

  const candidates: Candidate[] = [];

  for (const observer of observers) {
    const sensors = observer.sensors;
    if (!sensors) continue;
    const obsTeam = observer.team;

    // --- Bestehende/neue Kontakte: contact / update / hit ---------------------
    // Kontaktliste ID-sortiert (insertion-order-frei).
    const contactIds = Array.from(sensors.contacts.keys()).sort((a, b) => a - b);
    for (const contactId of contactIds) {
      const contact = sensors.contacts.get(contactId)!;
      const target = w.entities.get(contactId);
      if (!target) continue; // sollte als Kontakt existieren; defensiv.
      // Nur fremde Einheiten sind Intel: gleiches Team (eigene) und teamlose
      // Asteroiden (neutral, geteilte Wahrheit) werden NICHT gemeldet.
      const tTeam = teamOf(target);
      if (tTeam === undefined || tTeam === obsTeam) {
        // Trotzdem hp tracken, falls es je relevant wird? Nein — nur Intel-Ziele.
        continue;
      }

      const hp = hpOf(target) ?? 0;
      const key = hpKey(observer.id, contactId);
      const prevHp = lastSeenHp.get(key);
      lastSeenHp.set(key, hp);

      let eventType: ReportEventType;
      if (contact.firstTick === w.tick) {
        // NEU in Sicht → contact.
        eventType = 'contact';
      } else if (prevHp !== undefined && hp < prevHp) {
        // Beobachtbarer Schaden seit der letzten Sichtung → hit.
        eventType = 'hit';
      } else if ((w.tick - contact.firstTick) % INTEL_CONFIG.REPORT_RATE_TICKS === 0) {
        // Laufender Standort-Strom alle REPORT_RATE_TICKS, solange in Sicht.
        eventType = 'update';
      } else {
        // Kein Trigger in diesem Tick.
        continue;
      }

      candidates.push({
        observer,
        contactId,
        eventType,
        pos: { x: target.pos.x, y: target.pos.y },
        vel: { x: target.vel.x, y: target.vel.y },
        hp,
        distSq: distSq(observer.pos, target.pos),
        kind: target.kind,
        owner: ownerOf(target),
        team: teamOf(target),
      });
    }

    // --- Verlorene Kontakte: lost / destroyed ---------------------------------
    // `sensors.lost` ist transient pro Tick (B1). Ein Kontakt, dessen Entity NICHT
    // mehr existiert, gilt als `destroyed`; einer, der nur den Radius verließ, als
    // `lost`. ID-sortiert für Determinismus.
    const lostSorted = [...sensors.lost].sort((a, b) => a.id - b.id);
    for (const lost of lostSorted) {
      const target = w.entities.get(lost.id);
      const key = hpKey(observer.id, lost.id);
      const prevHp = lastSeenHp.get(key);
      // hp-Tracking dieses Kontakts schließen.
      lastSeenHp.delete(key);

      if (target) {
        // Existiert noch → nur außer Sicht. Nur fremde Einheiten melden.
        const tTeam = teamOf(target);
        if (tTeam === undefined || tTeam === obsTeam) continue;
        candidates.push({
          observer,
          contactId: lost.id,
          eventType: 'lost',
          pos: { x: target.pos.x, y: target.pos.y },
          vel: { x: target.vel.x, y: target.vel.y },
          hp: hpOf(target) ?? 0,
          distSq: distSq(observer.pos, target.pos),
          kind: target.kind,
          owner: ownerOf(target),
          team: teamOf(target),
        });
      } else {
        // Entity weg → zerstört. Letzte bekannte hp = 0; Position/Geschwindigkeit
        // sind nicht mehr abrufbar → Nullvektor (das `destroyed`-Event selbst trägt
        // die Information, die Pos ist nicht mehr maßgeblich). prevHp-Filter:
        // wurde der Kontakt nie als fremd getrackt, war er nie ein Intel-Ziel.
        if (prevHp === undefined) continue;
        candidates.push({
          observer,
          contactId: lost.id,
          eventType: 'destroyed',
          pos: { x: 0, y: 0 },
          vel: { x: 0, y: 0 },
          hp: 0,
          distSq: 0,
        });
      }
    }
  }

  // --- nearest-Dedup je (Beobachter-Owner, Kontakt) ---------------------------
  // OBSERVER_STRATEGY='nearest': sehen mehrere Beobachter DESSELBEN Spielers den
  // gleichen Kontakt, meldet nur der nächste. Tie-Break: kleinste Beobachter-Id.
  // (Pro Owner getrennt, da jeder Spieler seine eigene verzögerte Sicht erhält,
  //  DIS-A-41 §Teams.)
  const chosen = selectNearest(candidates);

  // --- Reports einplanen (Netz-Latenz, A2-Routing) ----------------------------
  for (const c of chosen) {
    const owner = c.observer.owner;
    const dest = activeStationOf(w, owner);
    if (dest === null) continue; // kein Ziel-Knoten → kein Report (still).

    // Quell-Knoten: der Beobachter selbst, wenn er ein Comms-Knoten ist
    // (Station/CombatShip); Drohnen sind KEINE eigenen Knoten (DIS-A-36) → sie
    // klinken über ihre aktive (Heimat-)Station ein, hier die aktive Station.
    const from = nodeExists(w, c.observer.id) ? c.observer.id : dest;

    const report: Report = {
      senderId: c.observer.id,
      timestamp: w.tick,
      entityId: c.contactId,
      pos: c.pos,
      vel: c.vel,
      heading: headingOf(c.vel),
      hp: c.hp,
      eventType: c.eventType,
      // Statische Identität mitführen (F-011) — bei `destroyed` undefined (Entity weg);
      // der Store-Eintrag trägt sie dann bereits aus dem Erst-Kontakt-Report.
      kind: c.kind,
      owner: c.owner,
      team: c.team,
    };

    if (from === dest) {
      // Quelle == Senke (z.B. eine Station beobachtet selbst, oder Drohne klinkt an
      // ihrer eigenen aktiven Station ein): kein Hop nötig, aber weiterhin NICHT
      // instant — ein Tick Mindest-Eigenlatenz, damit Reports nie im selben Tick
      // ankommen (konsistent mit MIN_LATENCY_TICKS des Netzes).
      schedule(w, { kind: 'report', report }, w.tick + INTEL_CONFIG.MIN_REPORT_LATENCY_TICKS);
      continue;
    }
    // Latenzbehaftet über das Netz zur aktiven Station routen (A2).
    const sent = sendRouted(w, from, dest, { kind: 'report', report });
    if (!sent) {
      // Kein Pfad (z.B. Quelle gerade kein Knoten) → Fallback Mindest-Eigenlatenz,
      // damit der Report nicht verloren geht und trotzdem nicht instant ankommt.
      schedule(w, { kind: 'report', report }, w.tick + INTEL_CONFIG.MIN_REPORT_LATENCY_TICKS);
    }
  }

  // F-021: hp-Tracking-Schlüssel verwaister Beobachter zurückfordern. `lost`-Übergänge
  // räumen Kontakt-Keys bereits oben; wird aber ein BEOBACHTER selbst zerstört, blieben
  // seine `${obs}:${contact}`-Keys sonst für immer liegen (langsames, unbegrenztes
  // Wachstum über ein Match). Günstiger, beschränkter Sweep gegen die aktuellen
  // Beobachter — der Modul-Zustand bleibt an die lebenden Einheiten gebunden (zusätzlich
  // zum Match-Reset via resetReports). Das Löschen während der keys()-Iteration ist
  // für `Map` definiert sicher.
  if (lastSeenHp.size > 0) {
    const liveObservers = new Set<EntityId>(observers.map((o) => o.id));
    for (const key of lastSeenHp.keys()) {
      const obsId = Number(key.slice(0, key.indexOf(':')));
      if (!liveObservers.has(obsId)) lastSeenHp.delete(key);
    }
  }
}

/**
 * `nearest`-Auswahl: behält je (Beobachter-Owner, Kontakt, eventType) nur den
 * Kandidaten mit der kleinsten Distanz; Tie-Break kleinste Beobachter-EntityId.
 * Deterministisch, kein PRNG. Trennung nach `eventType`, damit ein laufender
 * `update` einen gleichzeitigen `lost`/`destroyed` eines anderen Beobachters nicht
 * verdrängt (verschiedene Ereignisse desselben Kontakts dürfen koexistieren).
 *
 * F-018 (bewusste Semantik): Dadurch können für DASSELBE (Owner, Kontakt) in EINEM Tick
 * mehrere Reports unterschiedlichen `eventType` entstehen (z.B. `update` UND `lost`,
 * wenn ein Beobachter den Kontakt noch sieht und ein anderer ihn gerade verliert). Alle
 * tragen denselben `timestamp` und mergen im Intel-Store (C1) feldweise per LWW; das
 * Feld `lastEventType` spiegelt dann den ZULETZT eingespeisten Report dieses Ticks
 * (deterministisch über die stabile, ID-sortierte Erzeugungs-/Zustellreihenfolge). Das
 * ist gewollt: `pos`/`hp`/`destroyed` sind die maßgeblichen Felder; `lastEventType` ist
 * nur ein Hinweis. Eine Kollabierung auf EIN Ereignis pro (Owner, Kontakt)/Tick wäre eine
 * separate Design-Entscheidung (nicht hier).
 */
function selectNearest(candidates: Candidate[]): Candidate[] {
  const best = new Map<string, Candidate>();
  for (const c of candidates) {
    const key = `${c.observer.owner}:${c.contactId}:${c.eventType}`;
    const cur = best.get(key);
    if (
      cur === undefined ||
      c.distSq < cur.distSq ||
      (c.distSq === cur.distSq && c.observer.id < cur.observer.id)
    ) {
      best.set(key, c);
    }
  }
  return Array.from(best.values());
}
