// server/sim/comms/network.spec.ts
// Verifiziert DIS-74 (Comms-Netz-Datenmodell, KB DIS-A-36):
//  - edgeCost: Station↔Station < Schiff↔Schiff bei gleicher Distanz,
//    nie < MIN_LATENCY_TICKS, Ergebnis Integer,
//  - typeFactor: Station↔Station = 1.0, Schiff beteiligt = 2.0,
//  - Knotenklassifizierung: Station = backbone, combatShip = endpoint,
//    miningDrone/asteroid = kein eigener Knoten (deriveNodes lässt sie weg).
//
// Treibt die reinen Datenmodell-Funktionen direkt; KEIN Routing (das ist A2).

import { describe, expect, it } from 'vitest';
import { COMMS_CONFIG } from '../config.js';
import { createWorld, addEntity } from '../world.js';
import {
  type CommsNode,
  deriveNodes,
  edgeCost,
  nodeClass,
  typeFactor,
} from './network.js';
import { STATS } from '../config.js';

/** Knoten-Helfer für reine Kosten-Tests (Klasse + Position genügen). */
function node(id: number, cls: 'backbone' | 'endpoint', x: number, y: number): CommsNode {
  return { id, class: cls, pos: { x, y } };
}

describe('edgeCost', () => {
  it('Station↔Station ist günstiger als Schiff↔Schiff bei gleicher Distanz', () => {
    const a = node(1, 'backbone', 0, 0);
    const b = node(2, 'backbone', 1000, 0);
    const s1 = node(3, 'endpoint', 0, 0);
    const s2 = node(4, 'endpoint', 1000, 0);
    expect(edgeCost(a, b)).toBeLessThan(edgeCost(s1, s2));
  });

  it('ist nie kleiner als MIN_LATENCY_TICKS (selbst bei Distanz 0)', () => {
    const a = node(1, 'backbone', 50, 50);
    const b = node(2, 'backbone', 50, 50);
    expect(edgeCost(a, b)).toBeGreaterThanOrEqual(COMMS_CONFIG.MIN_LATENCY_TICKS);
    // Sehr nahe Endpunkte ebenfalls auf die Untergrenze geklemmt.
    const near1 = node(3, 'endpoint', 0, 0);
    const near2 = node(4, 'endpoint', 1, 0);
    expect(edgeCost(near1, near2)).toBeGreaterThanOrEqual(COMMS_CONFIG.MIN_LATENCY_TICKS);
  });

  it('liefert ganzzahlige Tick-Kosten', () => {
    // Distanz 333 → 333·2·0.01 = 6.66 → ceil = 7 (kein Float in der Ausgabe).
    const s1 = node(1, 'endpoint', 0, 0);
    const s2 = node(2, 'endpoint', 333, 0);
    const cost = edgeCost(s1, s2);
    expect(Number.isInteger(cost)).toBe(true);
    expect(cost).toBe(7);

    const a = node(3, 'backbone', 0, 0);
    const b = node(4, 'backbone', 333, 0);
    expect(Number.isInteger(edgeCost(a, b))).toBe(true);
    expect(edgeCost(a, b)).toBe(Math.ceil(333 * 1.0 * COMMS_CONFIG.LATENCY_SCALE));
  });

  it('ist symmetrisch in (u,v)', () => {
    const a = node(1, 'backbone', 12, 34);
    const b = node(2, 'endpoint', 567, 89);
    expect(edgeCost(a, b)).toBe(edgeCost(b, a));
  });
});

describe('typeFactor', () => {
  it('Station↔Station = FACTOR_STATION_STATION (1.0)', () => {
    const a = node(1, 'backbone', 0, 0);
    const b = node(2, 'backbone', 1, 1);
    expect(typeFactor(a, b)).toBe(COMMS_CONFIG.FACTOR_STATION_STATION);
  });

  it('Schiff beteiligt = FACTOR_SHIP (2.0)', () => {
    const station = node(1, 'backbone', 0, 0);
    const ship = node(2, 'endpoint', 1, 1);
    expect(typeFactor(station, ship)).toBe(COMMS_CONFIG.FACTOR_SHIP);
    const ship2 = node(3, 'endpoint', 2, 2);
    expect(typeFactor(ship, ship2)).toBe(COMMS_CONFIG.FACTOR_SHIP);
  });
});

describe('nodeClass / deriveNodes', () => {
  it('klassifiziert Station = backbone, combatShip = endpoint, Drohne/Asteroid = kein Knoten', () => {
    const w = createWorld(1);
    const stationId = addEntity(w, {
      kind: 'station',
      pos: { x: 0, y: 0 },
      vel: { x: 0, y: 0 },
      owner: 1,
      team: 1,
      hp: STATS.station.hp,
      maxHp: STATS.station.maxHp,
      store: { iron: 0 },
      queue: [],
    });
    const shipId = addEntity(w, {
      kind: 'combatShip',
      pos: { x: 100, y: 0 },
      vel: { x: 0, y: 0 },
      owner: 1,
      team: 1,
      hp: STATS.combatShip.hp,
      speed: STATS.combatShip.speed,
      sensorRadius: STATS.combatShip.sensorRadius,
      weapon: { ...STATS.combatShip.weapon },
      moveTarget: null,
    });
    addEntity(w, {
      kind: 'miningDrone',
      pos: { x: 50, y: 0 },
      vel: { x: 0, y: 0 },
      owner: 1,
      team: 1,
      hp: STATS.miningDrone.hp,
      speed: STATS.miningDrone.speed,
      cargo: 0,
      cargoCap: STATS.miningDrone.cargoCap,
      miningRate: STATS.miningDrone.miningRate,
      sensorRadius: STATS.miningDrone.sensorRadius,
      homeStation: stationId,
      mineState: 'idle',
      targetField: null,
    });
    addEntity(w, {
      kind: 'asteroid',
      pos: { x: 200, y: 0 },
      vel: { x: 0, y: 0 },
      ore: STATS.asteroid.ore,
      oreMax: STATS.asteroid.oreMax,
    });

    const station = w.entities.get(stationId)!;
    const ship = w.entities.get(shipId)!;
    expect(nodeClass(station)).toBe('backbone');
    expect(nodeClass(ship)).toBe('endpoint');

    const nodes = deriveNodes(w);
    // Nur Station + Schiff sind Knoten — Drohne/Asteroid nicht.
    expect(nodes.map((n) => n.id).sort((x, y) => x - y)).toEqual([stationId, shipId].sort((x, y) => x - y));
    expect(nodes.find((n) => n.id === stationId)?.class).toBe('backbone');
    expect(nodes.find((n) => n.id === shipId)?.class).toBe('endpoint');
  });
});
