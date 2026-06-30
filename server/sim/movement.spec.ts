// server/sim/movement.spec.ts
// Verifiziert DIS-59 (Pipeline-Schritt 3, Bewegung + Arena-Clamp):
//  - ein combatShip mit gesetztem moveTarget nähert sich über Ticks dem Ziel und
//    stoppt dort (vel→0, moveTarget→null),
//  - eine Einheit, die über R hinaus zielt/getrieben wird, hat nach dem Tick
//    |pos| ≤ R (harte Arena-Wand, radialer Clamp).

import { describe, expect, it } from 'vitest';
import { movementSystem } from './systems/movement.js';
import { MAP } from './config.js';
import { createWorld } from './world.js';
import type { CombatShip, WorldState } from './types.js';

/** Fügt ein steuerbares combatShip mit gegebenen Werten hinzu und gibt es zurück. */
function addShip(
  w: WorldState,
  init: { pos: { x: number; y: number }; speed: number; moveTarget: { x: number; y: number } | null },
): CombatShip {
  const id = w.nextId++;
  const ship: CombatShip = {
    id,
    kind: 'combatShip',
    pos: { x: init.pos.x, y: init.pos.y },
    vel: { x: 0, y: 0 },
    owner: 1,
    team: 1,
    hp: 120,
    speed: init.speed,
    sensorRadius: 200,
    weapon: { range: 80, damage: 8, fireRateTicks: 30, cooldownTicks: 0 },
    moveTarget: init.moveTarget,
  };
  w.entities.set(id, ship);
  return ship;
}

describe('movementSystem — Annäherung + Stopp', () => {
  it('ein combatShip mit moveTarget nähert sich über Ticks und stoppt am Ziel', () => {
    const w = createWorld(1);
    const ship = addShip(w, { pos: { x: 0, y: 0 }, speed: 5, moveTarget: { x: 20, y: 0 } });

    // Erster Tick: bewegt sich genau speed in Richtung Ziel, vel konsistent.
    movementSystem(w);
    expect(ship.pos.x).toBeCloseTo(5, 9);
    expect(ship.pos.y).toBeCloseTo(0, 9);
    expect(ship.vel.x).toBeCloseTo(5, 9);
    expect(ship.vel.y).toBeCloseTo(0, 9);
    expect(ship.moveTarget).not.toBeNull();

    // Monotone Annäherung über weitere Ticks bis zum Stopp.
    const distTo = () => Math.hypot(20 - ship.pos.x, 0 - ship.pos.y);
    let prev = distTo();
    for (let i = 0; i < 10 && ship.moveTarget !== null; i++) {
      movementSystem(w);
      const d = distTo();
      expect(d).toBeLessThanOrEqual(prev + 1e-9);
      prev = d;
    }

    // Am Ziel angekommen: exakt auf Ziel, vel = 0, moveTarget gelöscht.
    expect(ship.moveTarget).toBeNull();
    expect(ship.pos.x).toBeCloseTo(20, 9);
    expect(ship.pos.y).toBeCloseTo(0, 9);
    expect(ship.vel.x).toBe(0);
    expect(ship.vel.y).toBe(0);
  });

  it('hält ohne moveTarget (vel bleibt 0, pos unverändert)', () => {
    const w = createWorld(2);
    const ship = addShip(w, { pos: { x: 3, y: 4 }, speed: 5, moveTarget: null });
    movementSystem(w);
    expect(ship.pos).toEqual({ x: 3, y: 4 });
    expect(ship.vel).toEqual({ x: 0, y: 0 });
  });
});

describe('movementSystem — Arena-Clamp (harte Wand r ≤ R)', () => {
  it('eine über R hinaus getriebene Einheit hat nach dem Tick |pos| ≤ R', () => {
    const w = createWorld(3);
    const R = MAP.R;
    // Start nahe am Rand, Ziel weit außerhalb R, großer speed → Integration würde
    // ohne Clamp über R hinausschießen.
    const ship = addShip(w, {
      pos: { x: R - 1, y: 0 },
      speed: 1000,
      moveTarget: { x: R * 4, y: 0 },
    });

    movementSystem(w);

    const r = Math.hypot(ship.pos.x, ship.pos.y);
    expect(r).toBeLessThanOrEqual(R + 1e-6);
    // Auf den Rand geklemmt (radial), nicht auf 0 gesetzt.
    expect(r).toBeCloseTo(R, 6);
  });

  it('klemmt auch eine bereits außerhalb R platzierte Einheit auf den Rand', () => {
    const w = createWorld(4);
    const R = MAP.R;
    // pos außerhalb, moveTarget Richtung außen → integrateToward schiebt weiter raus,
    // Clamp zieht zurück auf |pos| = R.
    const ship = addShip(w, {
      pos: { x: R * 2, y: 0 },
      speed: 10,
      moveTarget: { x: R * 3, y: 0 },
    });

    movementSystem(w);

    const r = Math.hypot(ship.pos.x, ship.pos.y);
    expect(r).toBeLessThanOrEqual(R + 1e-6);
    expect(r).toBeCloseTo(R, 6);
  });
});
