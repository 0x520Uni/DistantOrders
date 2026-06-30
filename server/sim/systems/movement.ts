// server/sim/systems/movement.ts
// Pipeline-Schritt 3: Bewegung (DIS-59). Ersetzt den DIS-57 No-op-Stub — die
// Pipeline importiert AUSSCHLIESSLICH diese Implementierung (kein paralleler Pfad).
//
// Bewegt steuerbare Einheiten pro Tick zu ihrem Ziel (einfache Steering-
// Integration mit `speed`), hält `vel`/`pos` konsistent und klemmt JEDE bewegte
// Position auf die harte Arena-Wand `r ≤ R` (DIS-37, R = MAP.R aus config.ts).
//
// - combatShip: `moveTarget` (gesetzt durch den `move`-Command, DIS-57) wird
//   angesteuert; bei Erreichen (innerhalb Epsilon) stoppt das Schiff (vel→0,
//   moveTarget→null).
// - miningDrone: nutzt DIESELBE Integration als Bewegungsbasis (zum Feld/heim).
//   Die FSM-Übergänge selbst liegen in DIS-60 (T8) — hier nur Bewegung; kein
//   eigener Drohnen-Bewegungspfad.
//
// Headless, deterministisch: kein Math.random (Jitter ginge nur über w.rng).
// Reflektierte Feldnamen (pos/vel/speed/moveTarget/R) NICHT umbenennen.

import { MAP } from '../config.js';
import type { CombatShip, MiningDrone, Vec2, WorldState } from '../types.js';

/** Sub-Tick-Epsilon: näher als das gilt als „am Ziel". */
const ARRIVE_EPSILON = 1e-6;

/** Schritt 3 der Pipeline: Bewegung. Mutiert `pos`/`vel` der bewegten Entities. */
export function movementSystem(w: WorldState): void {
  const R = MAP.R;
  for (const e of w.entities.values()) {
    if (e.kind === 'combatShip') {
      stepCombatShip(e);
    } else if (e.kind === 'miningDrone') {
      stepMiningDrone(w, e);
    } else {
      // Stationen/Asteroiden bewegen sich nicht.
      continue;
    }
    clampToArena(e.pos, R);
  }
}

/**
 * Steuert ein combatShip pro Tick zu `moveTarget`. Bei Erreichen innerhalb eines
 * speed-Schritts wird exakt aufs Ziel gesetzt, `vel`→0 und `moveTarget`→null.
 */
function stepCombatShip(ship: CombatShip): void {
  const target = ship.moveTarget;
  if (target === null) {
    ship.vel.x = 0;
    ship.vel.y = 0;
    return;
  }
  const arrived = integrateToward(ship.pos, ship.vel, target, ship.speed);
  if (arrived) {
    ship.moveTarget = null;
  }
}

/**
 * Bewegt eine miningDrone zu ihrem aktuellen Ziel (Feld bzw. Heimstation),
 * sofern eines gesetzt ist. Die Zielwahl/FSM ist DIS-60; hier nur die
 * Integration über DIESELBE Steering-Funktion wie das combatShip. Solange T8 kein
 * konkretes Ziel liefert, hält die Drohne (kein paralleler Bewegungspfad).
 */
function stepMiningDrone(w: WorldState, drone: MiningDrone): void {
  const target = droneTarget(w, drone);
  if (target === null) {
    drone.vel.x = 0;
    drone.vel.y = 0;
    return;
  }
  integrateToward(drone.pos, drone.vel, target, drone.speed);
}

/**
 * Aktuelles Bewegungsziel einer Drohne, abgeleitet aus ihrer Mining-FSM (DIS-60):
 * im Zustand `toField` das `targetField` (Asteroid), im Zustand `toHome` die
 * `homeStation`. In `idle`/`mining`/`unloading` (oder bei fehlendem Ziel) fährt sie
 * nicht. Die FSM-Übergänge selbst liegen in economy (Schritt 5); hier wird nur das
 * Ziel aufgelöst und über DIESELBE Integration angesteuert (kein paralleler Pfad).
 */
function droneTarget(w: WorldState, drone: MiningDrone): Vec2 | null {
  let id: number | null = null;
  if (drone.mineState === 'toField') id = drone.targetField;
  else if (drone.mineState === 'toHome') id = drone.homeStation;
  if (id === null) return null;
  const target = w.entities.get(id);
  if (!target) return null;
  return target.pos;
}

/**
 * Bewegt `pos` einen `speed`-Schritt Richtung `target` und hält `vel` konsistent
 * (vel = tatsächliche Verschiebung dieses Ticks). Gibt true zurück, wenn das Ziel
 * in diesem Tick erreicht wurde (Restdistanz ≤ speed): dann pos = target, vel = 0.
 */
function integrateToward(pos: Vec2, vel: Vec2, target: Vec2, speed: number): boolean {
  const dx = target.x - pos.x;
  const dy = target.y - pos.y;
  const dist = Math.hypot(dx, dy);
  if (dist <= ARRIVE_EPSILON || dist <= speed) {
    // Innerhalb eines Schritts: exakt aufs Ziel setzen und anhalten.
    pos.x = target.x;
    pos.y = target.y;
    vel.x = 0;
    vel.y = 0;
    return true;
  }
  const stepX = (dx / dist) * speed;
  const stepY = (dy / dist) * speed;
  pos.x += stepX;
  pos.y += stepY;
  vel.x = stepX;
  vel.y = stepY;
  return false;
}

/**
 * Harte Arena-Wand (DIS-37): liegt `pos` außerhalb des Kreises mit Radius `R`,
 * wird es radial auf den Rand geklemmt (`pos = pos/|pos| * R`). Exportiert, damit
 * andere autonome Bewegungspfade (z.B. die Scout-Perimeter-Bahn) DENSELBEN Clamp
 * nutzen statt ihn zu duplizieren (F-010).
 */
export function clampToArena(pos: Vec2, R: number): void {
  const r = Math.hypot(pos.x, pos.y);
  if (r > R && r > 0) {
    const k = R / r;
    pos.x *= k;
    pos.y *= k;
  }
}
