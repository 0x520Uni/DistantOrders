// server/room/matchReset.spec.ts
// F-012: resetMatchModuleState() setzt ALLE modul-internen Sim-Singletons zurück, die NICHT
// Teil des serialisierten WorldState sind — insbesondere das hp-Tracking in reports.ts
// (lastSeenHp), das zuvor beim In-place-Match-Reset (MatchRoom.maybeReset) hängenblieb und so
// stale per-Beobachter-hp ins Folgematch trug. Zentralisiert, damit kein Singleton vergessen wird.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addEntity, createWorld } from '../sim/world.js';
import { STATS } from '../sim/config.js';
import { sensorSystem } from '../sim/systems/sensors.js';
import { lastSeenHpSize, reportSystem } from '../sim/systems/reports.js';
import { getPlayerIntel, ingestReportIntoStore } from '../sim/intel/intelStore.js';
import type { Report } from '../sim/systems/reports.js';
import type { WorldState } from '../sim/types.js';
import { resetMatchModuleState } from './matchReset.js';

beforeEach(() => resetMatchModuleState());
afterEach(() => resetMatchModuleState());

function addStation(w: WorldState, x: number, y: number, owner: number, team: number): number {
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

function addShip(w: WorldState, x: number, y: number, owner: number, team: number, sensorRadius = 300): number {
  return addEntity(w, {
    kind: 'combatShip',
    pos: { x, y },
    vel: { x: 0, y: 0 },
    owner,
    team,
    hp: STATS.combatShip.hp,
    speed: STATS.combatShip.speed,
    sensorRadius,
    weapon: { ...STATS.combatShip.weapon },
    moveTarget: null,
  });
}

function someReport(entityId: number): Report {
  return {
    senderId: 0,
    timestamp: 0,
    entityId,
    pos: { x: 1, y: 1 },
    vel: { x: 0, y: 0 },
    heading: 0,
    hp: 5,
    eventType: 'update',
    kind: 'combatShip',
    owner: 2,
    team: 2,
  };
}

describe('resetMatchModuleState — F-012: leert alle modul-internen Sim-Singletons', () => {
  it('leert Player-Intel-Store UND das hp-Tracking (lastSeenHp) beim Match-Reset', () => {
    const w = createWorld(1);
    addStation(w, 0, 0, 1, 1); // Report-Senke (sieht den Feind NICHT — weit weg)
    addShip(w, 1000, 0, 1, 1, 300); // Beobachter
    addShip(w, 1100, 0, 2, 2, 50); // Feind: nur im Beobachter-Radius (Distanz 100 < 300)

    // hp-Tracking über die echte Sensor→Report-Kette füllen.
    sensorSystem(w);
    reportSystem(w);
    expect(lastSeenHpSize()).toBeGreaterThan(0);

    // Player-Intel-Store füllen.
    ingestReportIntoStore(1, someReport(42));
    expect(getPlayerIntel(1)).toBeDefined();

    // Der zentrale Reset MUSS beide leeren (F-012: zuvor blieb lastSeenHp hängen).
    resetMatchModuleState();
    expect(lastSeenHpSize()).toBe(0);
    expect(getPlayerIntel(1)).toBeUndefined();
  });
});
