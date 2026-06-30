// server/sim/mapgen.spec.ts
import { describe, it, expect } from 'vitest';
import { generateMap } from './mapgen.js';
import { createWorld } from './world.js';
import { MAP, SPAWN_RADIUS } from './config.js';
import type { Asteroid, CombatShip, Station, WorldState } from './types.js';

/** Welt mit zwei Spielerslots, bereit für generateMap. */
function makeWorld(seed: number): WorldState {
  const w = createWorld(seed);
  w.players = [
    { id: 1, team: 1 },
    { id: 2, team: 2 },
  ];
  return w;
}

function stations(w: WorldState): Station[] {
  return Array.from(w.entities.values()).filter((e): e is Station => e.kind === 'station');
}
function ships(w: WorldState): CombatShip[] {
  return Array.from(w.entities.values()).filter((e): e is CombatShip => e.kind === 'combatShip');
}
function asteroids(w: WorldState): Asteroid[] {
  return Array.from(w.entities.values()).filter((e): e is Asteroid => e.kind === 'asteroid');
}

describe('generateMap', () => {
  it('same seed → identical entities (positions, ids, ore)', () => {
    const a = makeWorld(12345);
    const b = makeWorld(12345);
    generateMap(a);
    generateMap(b);
    const ea = Array.from(a.entities.values());
    const eb = Array.from(b.entities.values());
    expect(eb).toEqual(ea);
    expect(b.nextId).toBe(a.nextId);
    expect(b.rng).toEqual(a.rng);
  });

  it('different seed → different layout', () => {
    const a = makeWorld(1);
    const b = makeWorld(2);
    generateMap(a);
    generateMap(b);
    // Asteroid-Positionen sollten sich unterscheiden (Spawns sind nur durch den
    // seeded Winkel-Offset verschieden).
    const pa = asteroids(a).map((e) => `${e.pos.x},${e.pos.y}`);
    const pb = asteroids(b).map((e) => `${e.pos.x},${e.pos.y}`);
    expect(pa).not.toEqual(pb);
  });

  it('exactly 2 spawns, 180° opposite at r ≈ 0.8R, each 1 station + 1 combatShip at right owner', () => {
    const w = makeWorld(777);
    generateMap(w);
    const st = stations(w);
    const sh = ships(w);
    expect(st).toHaveLength(2);
    expect(sh).toHaveLength(2);

    // Beide Stationen auf r ≈ 0.8R.
    for (const s of st) {
      const r = Math.hypot(s.pos.x, s.pos.y);
      expect(r).toBeCloseTo(SPAWN_RADIUS, 6);
      expect(SPAWN_RADIUS).toBeCloseTo(MAP.R * 0.8, 6);
    }

    // 180° gegenüber: Summe der Positionen ≈ (0,0).
    expect(st[0]!.pos.x + st[1]!.pos.x).toBeCloseTo(0, 6);
    expect(st[0]!.pos.y + st[1]!.pos.y).toBeCloseTo(0, 6);

    // Owner/Team korrekt vergeben und je Owner genau 1 Station + 1 combatShip.
    // Das Schiff liegt 200 wu einwärts von der Station (SHIP_SPAWN_OFFSET).
    for (const owner of [1, 2]) {
      const os = st.filter((s) => s.owner === owner);
      const osh = sh.filter((s) => s.owner === owner);
      expect(os).toHaveLength(1);
      expect(osh).toHaveLength(1);
      expect(os[0]!.team).toBe(owner);
      expect(osh[0]!.team).toBe(owner);
      // Schiff liegt auf derselben Linie (Richtung Zentrum) wie Station, 200 wu näher.
      const stationR = Math.hypot(os[0]!.pos.x, os[0]!.pos.y);
      const shipR = Math.hypot(osh[0]!.pos.x, osh[0]!.pos.y);
      expect(stationR - shipR).toBeCloseTo(200, 3);
    }
  });

  it('asteroids cluster, keep min-distance, lie within R, finite ore, neutral', () => {
    const w = makeWorld(555);
    generateMap(w);
    const ast = asteroids(w);
    expect(ast.length).toBeGreaterThan(0);

    const R = MAP.R;
    const minDist = MAP.asteroids.clusterRadius / 4;

    let oreSum = 0;
    for (const e of ast) {
      // innerhalb R
      expect(Math.hypot(e.pos.x, e.pos.y)).toBeLessThanOrEqual(R + 1e-6);
      // endliches, positives Erz
      expect(e.ore).toBeGreaterThan(0);
      expect(e.oreMax).toBeGreaterThan(0);
      expect(Number.isFinite(e.ore)).toBe(true);
      oreSum += e.ore;
      // neutral: kein owner/team-Feld auf Asteroid
      expect('owner' in e).toBe(false);
      expect('team' in e).toBe(false);
    }
    expect(Number.isFinite(oreSum)).toBe(true);
    expect(oreSum).toBeGreaterThan(0);

    // Mindestabstand: keine zwei Asteroiden näher als minDist.
    for (let i = 0; i < ast.length; i++) {
      for (let j = i + 1; j < ast.length; j++) {
        const d = Math.hypot(ast[i]!.pos.x - ast[j]!.pos.x, ast[i]!.pos.y - ast[j]!.pos.y);
        expect(d).toBeGreaterThanOrEqual(minDist - 1e-9);
      }
    }

    // Cluster: mindestens ein Paar liegt innerhalb eines Cluster-Durchmessers
    // beieinander (Beleg, dass geclustert, nicht uniform gestreut wird).
    let hasClosePair = false;
    const clusterDiam = MAP.asteroids.clusterRadius * 2;
    outer: for (let i = 0; i < ast.length; i++) {
      for (let j = i + 1; j < ast.length; j++) {
        const d = Math.hypot(ast[i]!.pos.x - ast[j]!.pos.x, ast[i]!.pos.y - ast[j]!.pos.y);
        if (d <= clusterDiam) {
          hasClosePair = true;
          break outer;
        }
      }
    }
    expect(hasClosePair).toBe(true);
  });
});
