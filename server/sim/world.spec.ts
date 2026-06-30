// server/sim/world.spec.ts
import { describe, it, expect } from 'vitest';
import {
  addEntity,
  byKind,
  createWorld,
  deserialize,
  removeEntity,
  serialize,
} from './world.js';
import type { EntityInit } from './world.js';
import { nextRandom } from './prng.js';
import type { Asteroid, ScoutDrone, Station } from './types.js';

function makeStation(): EntityInit {
  return {
    kind: 'station',
    pos: { x: 0, y: 0 },
    vel: { x: 0, y: 0 },
    owner: 1,
    team: 1,
    hp: 1000,
    maxHp: 1000,
    store: { iron: 0 },
    queue: [],
  } satisfies Omit<Station, 'id'>;
}

function makeAsteroid(ore = 500): EntityInit {
  return {
    kind: 'asteroid',
    pos: { x: 10, y: 10 },
    vel: { x: 0, y: 0 },
    ore,
    oreMax: ore,
  } satisfies Omit<Asteroid, 'id'>;
}

function makeScout(): EntityInit {
  return {
    kind: 'scoutDrone',
    pos: { x: 5, y: -5 },
    vel: { x: 0, y: 0 },
    owner: 1,
    team: 1,
    hp: 25,
    speed: 2.5,
    sensorRadius: 240,
    homeStation: 1,
    mode: 'prospector',
    patrolAngle: 1.2345,
  } satisfies Omit<ScoutDrone, 'id'>;
}

describe('world helpers', () => {
  it('createWorld initialises empty world with rng data', () => {
    const w = createWorld(42);
    expect(w.tick).toBe(0);
    expect(w.seed).toBe(42);
    expect(w.entities.size).toBe(0);
    expect(w.nextId).toBe(1);
    expect(w.winner).toBeNull();
    expect(w.rng).toEqual({ seed: 42, cursor: 0 });
    expect(typeof w.rng).toBe('object');
  });

  it('addEntity assigns rising EntityIds', () => {
    const w = createWorld(1);
    const id1 = addEntity(w, makeStation());
    const id2 = addEntity(w, makeAsteroid());
    const id3 = addEntity(w, makeAsteroid());
    expect(id1).toBe(1);
    expect(id2).toBe(2);
    expect(id3).toBe(3);
    expect(w.entities.size).toBe(3);
    expect(w.entities.get(id1)?.id).toBe(1);
  });

  it('removeEntity removes by id', () => {
    const w = createWorld(1);
    const id = addEntity(w, makeStation());
    expect(removeEntity(w, id)).toBe(true);
    expect(w.entities.has(id)).toBe(false);
    expect(removeEntity(w, 999)).toBe(false);
  });

  it('byKind filters by kind', () => {
    const w = createWorld(1);
    addEntity(w, makeStation());
    addEntity(w, makeAsteroid());
    addEntity(w, makeAsteroid());
    expect(byKind(w, 'station')).toHaveLength(1);
    expect(byKind(w, 'asteroid')).toHaveLength(2);
    expect(byKind(w, 'combatShip')).toHaveLength(0);
    expect(byKind<Station>(w, 'station')[0]?.kind).toBe('station');
  });

  it('deserialize(serialize(w)) is structurally equal incl rng.cursor and entities', () => {
    const w = createWorld(7);
    addEntity(w, makeStation());
    addEntity(w, makeAsteroid(300));
    w.tick = 123;
    nextRandom(w.rng); // advance cursor so it is non-zero
    nextRandom(w.rng);
    expect(w.rng.cursor).toBe(2);

    const data = serialize(w);
    // serialize liefert reine JSON-Daten (entities als Array, rng als {seed,cursor})
    expect(Array.isArray(data.entities)).toBe(true);
    expect(data.rng).toEqual({ seed: 7, cursor: 2 });

    const round = deserialize(data);
    expect(round.tick).toBe(w.tick);
    expect(round.seed).toBe(w.seed);
    expect(round.nextId).toBe(w.nextId);
    expect(round.winner).toBe(w.winner);
    expect(round.rng).toEqual(w.rng);
    expect(round.entities).toBeInstanceOf(Map);
    expect(round.entities.size).toBe(w.entities.size);
    expect(Array.from(round.entities.values())).toEqual(Array.from(w.entities.values()));
  });

  it('F-036: serialize/deserialize erhält Scout-Felder (mode, patrolAngle) verlustfrei', () => {
    const w = createWorld(11);
    addEntity(w, makeStation());
    const scoutId = addEntity(w, makeScout());

    const round = deserialize(serialize(w));
    const s = round.entities.get(scoutId);
    expect(s?.kind).toBe('scoutDrone');
    if (s?.kind !== 'scoutDrone') throw new Error('not a scout');
    expect(s.mode).toBe('prospector');
    expect(s.patrolAngle).toBeCloseTo(1.2345, 12);
    expect(s.homeStation).toBe(1);
    expect(s.sensorRadius).toBe(240);
  });

  it('serialized world is JSON-roundtrip safe and contains no function', () => {
    const w = createWorld(3);
    addEntity(w, makeStation());
    const data = serialize(w);
    const json = JSON.parse(JSON.stringify(data));
    expect(json).toEqual(data);
    // kein Funktionswert irgendwo im serialisierten Objekt
    const hasFn = JSON.stringify(data, (_k, v) => {
      if (typeof v === 'function') throw new Error('function found');
      return v;
    });
    expect(typeof hasFn).toBe('string');
  });
});
