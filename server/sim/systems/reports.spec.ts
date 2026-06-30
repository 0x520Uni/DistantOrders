// server/sim/systems/reports.spec.ts
// Verifiziert DIS-78 (Pipeline-Schritt 7, Report-Anteil):
//  - ein neuer fremder Kontakt erzeugt genau EINEN `contact`-Report,
//  - solange in Sicht folgt alle REPORT_RATE_TICKS (=2) ein `update`,
//  - Kontaktverlust erzeugt `lost`, eine zerstörte (entfernte) Entity `destroyed`,
//  - sehen mehrere Beobachter desselben Spielers denselben Kontakt, meldet nur der
//    nächste (`nearest`, Tie-Break kleinste Beobachter-Id),
//  - Reports landen mit netz-berechnetem `arrivalTick > sendTick` in der Queue
//    (NICHT instant).
//
// Treibt sensorSystem (B1) → reportSystem (B2) direkt, in der Schritt-7-Reihenfolge.
// Alle Koordinaten innerhalb der Arena (|pos| <= MAP.R). Headless/deterministisch.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addEntity, createWorld } from '../world.js';
import { STATS } from '../config.js';
import { sensorSystem } from './sensors.js';
import { lastSeenHpSize, reportSystem, resetReports, type Report } from './reports.js';
import type { EntityId, WorldState } from '../types.js';
import type { ScheduledMessage } from '../commands.js';

beforeEach(() => {
  resetReports();
});
afterEach(() => {
  resetReports();
});

/** Fügt eine Station (Backbone-Knoten, Report-Senke) hinzu. */
function addStation(w: WorldState, x: number, y: number, owner: number, team: number): EntityId {
  return addEntity(w, {
    kind: 'station',
    pos: { x, y },
    vel: { x: 0, y: 0 },
    owner,
    team,
    hp: STATS.station.hp,
    maxHp: STATS.station.maxHp,
    store: { iron: 0 },
    queue: [],
    sensorRadius: STATS.station.sensorRadius,
  });
}

/** Fügt ein CombatShip (Endpunkt-Knoten / Beobachter) hinzu. */
function addShip(
  w: WorldState,
  x: number,
  y: number,
  owner: number,
  team: number,
  sensorRadius = 200,
  hp: number = STATS.combatShip.hp,
): EntityId {
  return addEntity(w, {
    kind: 'combatShip',
    pos: { x, y },
    vel: { x: 0, y: 0 },
    owner,
    team,
    hp,
    speed: STATS.combatShip.speed,
    sensorRadius,
    weapon: { ...STATS.combatShip.weapon },
    moveTarget: null,
  });
}

/** Alle Report-Payloads aus der Queue (in Queue-Reihenfolge). */
function reportsInQueue(w: WorldState): { msg: ScheduledMessage; report: Report }[] {
  return w.messageQueue
    .filter((m) => m.payload.kind === 'report')
    .map((m) => ({ msg: m, report: (m.payload as { kind: 'report'; report: Report }).report }));
}

/** Ein Tick Schritt-7 (sensors → reports), ohne tick++ (Test steuert tick selbst). */
function step7(w: WorldState): void {
  sensorSystem(w);
  reportSystem(w);
}

describe('reportSystem — Trigger-Events (DIS-78)', () => {
  it('ein neuer fremder Kontakt erzeugt genau einen contact-Report', () => {
    const w = createWorld(1);
    addStation(w, 0, 0, 1, 1); // Report-Senke des Beobachters
    const observer = addShip(w, 100, 0, 1, 1, 200); // owner/team 1
    const enemy = addShip(w, 200, 0, 2, 2, 200); // Distanz 100 < 200 → in Sicht

    step7(w);

    const reps = reportsInQueue(w);
    const contacts = reps.filter((r) => r.report.eventType === 'contact');
    expect(contacts).toHaveLength(1);
    const r = contacts[0]!.report;
    expect(r.entityId).toBe(enemy);
    expect(r.senderId).toBe(observer);
    expect(r.timestamp).toBe(w.tick);
    // pos/vel/heading IMMER dabei.
    expect(r.pos).toEqual({ x: 200, y: 0 });
    expect(r.vel).toEqual({ x: 0, y: 0 });
    expect(typeof r.heading).toBe('number');
    expect(r.hp).toBe(STATS.combatShip.hp);
  });

  it('eigene Einheiten und neutrale Asteroiden erzeugen KEINEN Report', () => {
    const w = createWorld(1);
    addStation(w, 0, 0, 1, 1);
    addShip(w, 100, 0, 1, 1, 300); // Beobachter
    addShip(w, 150, 0, 1, 1, 300); // EIGENE Einheit (team 1) in Sicht
    addEntity(w, {
      kind: 'asteroid',
      pos: { x: 130, y: 0 },
      vel: { x: 0, y: 0 },
      ore: 100,
      oreMax: 100,
    }); // neutral in Sicht

    step7(w);

    expect(reportsInQueue(w)).toHaveLength(0);
  });

  it('solange sichtbar folgt alle REPORT_RATE_TICKS (=2) ein update', () => {
    const w = createWorld(1);
    addStation(w, 0, 0, 1, 1);
    addShip(w, 100, 0, 1, 1, 300); // Beobachter
    addShip(w, 200, 0, 2, 2, 300); // Feind in Sicht

    // tick 0: contact (firstTick==0).
    step7(w);
    expect(reportsInQueue(w).map((r) => r.report.eventType)).toEqual(['contact']);
    w.messageQueue.length = 0;

    // tick 1: (1-0)%2 != 0 → kein Trigger.
    w.tick = 1;
    step7(w);
    expect(reportsInQueue(w)).toHaveLength(0);

    // tick 2: (2-0)%2 == 0 → update.
    w.tick = 2;
    step7(w);
    expect(reportsInQueue(w).map((r) => r.report.eventType)).toEqual(['update']);
    w.messageQueue.length = 0;

    // tick 4: erneut update.
    w.tick = 4;
    step7(w);
    expect(reportsInQueue(w).map((r) => r.report.eventType)).toEqual(['update']);
  });

  it('Kontaktverlust (außer Sicht) erzeugt einen lost-Report', () => {
    const w = createWorld(1);
    addStation(w, 0, 0, 1, 1);
    addShip(w, 100, 0, 1, 1, 200); // Beobachter
    const enemy = addShip(w, 200, 0, 2, 2, 200); // in Sicht (Distanz 100)

    step7(w); // contact
    w.messageQueue.length = 0;

    // Feind verlässt den Radius (Distanz 400 > 200), existiert aber weiter.
    w.entities.get(enemy)!.pos.x = 500;
    w.tick = 1;
    step7(w);

    const reps = reportsInQueue(w);
    expect(reps.map((r) => r.report.eventType)).toContain('lost');
    const lost = reps.find((r) => r.report.eventType === 'lost')!.report;
    expect(lost.entityId).toBe(enemy);
  });

  it('eine zwischen Sichtungen entfernte (zerstörte) Entity erzeugt destroyed', () => {
    const w = createWorld(1);
    addStation(w, 0, 0, 1, 1);
    addShip(w, 100, 0, 1, 1, 200); // Beobachter
    const enemy = addShip(w, 200, 0, 2, 2, 200);

    step7(w); // contact (trackt den Feind)
    w.messageQueue.length = 0;

    // Feind wird zerstört (aus w.entities entfernt) → erscheint in sensors.lost,
    // Entity existiert aber nicht mehr → destroyed (nicht lost).
    w.entities.delete(enemy);
    w.tick = 1;
    step7(w);

    const reps = reportsInQueue(w);
    const destroyed = reps.filter((r) => r.report.eventType === 'destroyed');
    expect(destroyed).toHaveLength(1);
    expect(destroyed[0]!.report.entityId).toBe(enemy);
    expect(destroyed[0]!.report.hp).toBe(0);
  });

  it('beobachtbarer hp-Verlust eines Kontakts erzeugt hit', () => {
    const w = createWorld(1);
    addStation(w, 0, 0, 1, 1);
    addShip(w, 100, 0, 1, 1, 300); // Beobachter
    const enemy = addShip(w, 150, 0, 2, 2, 300, 100); // hp 100, in Sicht

    step7(w); // contact (merkt hp 100)
    w.messageQueue.length = 0;

    // hp sinkt → hit (auch an einem Nicht-update-Tick).
    const e = w.entities.get(enemy)!;
    if (e.kind === 'combatShip') e.hp = 60;
    w.tick = 1;
    step7(w);

    const reps = reportsInQueue(w);
    const hits = reps.filter((r) => r.report.eventType === 'hit');
    expect(hits).toHaveLength(1);
    expect(hits[0]!.report.entityId).toBe(enemy);
    expect(hits[0]!.report.hp).toBe(60);
  });
});

describe('reportSystem — nearest-Beobachterauswahl', () => {
  it('sehen mehrere Beobachter desselben Spielers denselben Kontakt, meldet nur der nächste', () => {
    const w = createWorld(1);
    addStation(w, 0, 0, 1, 1); // Senke
    const near = addShip(w, 100, 0, 1, 1, 400); // Distanz zum Feind 100
    const far = addShip(w, -200, 0, 1, 1, 400); // Distanz zum Feind 400
    const enemy = addShip(w, 200, 0, 2, 2, 200);

    step7(w);

    const contacts = reportsInQueue(w).filter((r) => r.report.eventType === 'contact');
    // Beide Beobachter SEHEN den Feind (lokale Sensorliste), aber nur EINER meldet.
    expect(contacts).toHaveLength(1);
    expect(contacts[0]!.report.senderId).toBe(near);
    expect(contacts[0]!.report.senderId).not.toBe(far);
    expect(contacts[0]!.report.entityId).toBe(enemy);
  });

  it('Tie-Break bei gleicher Distanz: kleinste Beobachter-EntityId meldet', () => {
    const w = createWorld(1);
    // Station weit weg (sieht den Feind NICHT, sonst wäre sie Distanz-0-Beobachter).
    addStation(w, -1500, 0, 1, 1); // id 1
    const a = addShip(w, 500, 100, 1, 1, 400); // id 2, Distanz 100 zum Feind
    const b = addShip(w, 500, -100, 1, 1, 400); // id 3, Distanz 100 zum Feind
    addShip(w, 500, 0, 2, 2, 50); // Feind id 4 (kleiner Sensor → sieht keinen Eigenen)

    step7(w);

    const contacts = reportsInQueue(w).filter((r) => r.report.eventType === 'contact');
    expect(contacts).toHaveLength(1);
    expect(contacts[0]!.report.senderId).toBe(Math.min(a, b)); // kleinere Id gewinnt
  });
});

describe('reportSystem — F-021: hp-Tracking-Keys verwaister Beobachter werden zurückgefordert', () => {
  it('wird ein Beobachter zerstört, gibt der nächste reportSystem-Lauf seine lastSeenHp-Keys frei', () => {
    const w = createWorld(1);
    // Station als Senke, ABER weit weg vom Feind (sieht ihn NICHT → erzeugt selbst keinen Key).
    addStation(w, 0, 0, 1, 1);
    // Beobachter-Schiff sieht den Feind exklusiv.
    const observer = addShip(w, 1000, 0, 1, 1, 300);
    addShip(w, 1100, 0, 2, 2, 50); // Feind: nur im Radius des Beobachters (Distanz 100 < 300)

    step7(w); // contact → lastSeenHp-Key (observer:enemy) angelegt
    expect(lastSeenHpSize()).toBeGreaterThan(0);

    // Beobachter zerstört (aus der Welt entfernt) → seine Keys wären sonst verwaist.
    w.entities.delete(observer);
    w.tick = 1;
    step7(w); // nächster Lauf: Sweep gegen die lebenden Beobachter gibt die Keys frei

    expect(lastSeenHpSize()).toBe(0);
  });
});

describe('reportSystem — Netz-Latenz (nicht instant)', () => {
  it('Reports landen mit arrivalTick > sendTick in der Queue', () => {
    const w = createWorld(1);
    // Station weit weg vom Beobachter → spürbare Netz-Latenz beim Routing.
    addStation(w, -1000, 0, 1, 1);
    addShip(w, 1000, 0, 1, 1, 400); // Beobachter
    addShip(w, 1100, 0, 2, 2, 400); // Feind in Sicht

    expect(w.tick).toBe(0);
    step7(w);

    const reps = reportsInQueue(w);
    expect(reps.length).toBeGreaterThan(0);
    for (const r of reps) {
      expect(r.msg.arrivalTick).toBeGreaterThan(w.tick); // strikt später als jetzt
    }
  });

  it('auch eine selbst beobachtende Station stellt nicht im selben Tick zu', () => {
    const w = createWorld(1);
    // Station ist hier zugleich Beobachter UND Senke (Quelle==Senke) → Mindest-Latenz.
    addStation(w, 0, 0, 1, 1);
    addShip(w, 100, 0, 2, 2, 50); // Feind in Stations-Sensorradius (300)

    step7(w);

    const reps = reportsInQueue(w);
    expect(reps.length).toBeGreaterThan(0);
    for (const r of reps) {
      expect(r.msg.arrivalTick).toBeGreaterThan(w.tick);
    }
  });
});
