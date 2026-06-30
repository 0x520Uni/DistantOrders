// server/sim/mapgen.ts
// Deterministische Kartengenerierung (DIS-37, Phase 1): Kreis-Arena Radius R mit
// zwei seeded Spawns 180° gegenüber auf r ≈ 0.8R (je Station + Startschiff) und
// endlichen Eisen-Asteroidenfeldern als Cluster.
//
// Reine Daten-Operation auf dem WorldState — KEINE System-/Tick-Logik. Aller Zufall
// zieht ausschließlich aus w.rng via nextRandom (NIE Math.random); Tie-Breaks/IDs
// bleiben stabil, damit gleicher Seed identische entities erzeugt. Die harte
// Wand-Semantik (r ≤ R-Clamp) lebt in der Bewegung (DIS-59) — Mapgen platziert
// nichts außerhalb R. Asteroiden bleiben neutral (owner-los).

import { MAP, SPAWN_RADIUS, STATS } from './config.js';
import { nextRandom } from './prng.js';
import type { Vec2, WorldState } from './types.js';
import { addEntity } from './world.js';

/** Zufälliger Float in [min, max) aus dem seeded PRNG. */
function randRange(w: WorldState, min: number, max: number): number {
  return min + nextRandom(w.rng) * (max - min);
}

/** Ganzzahliger Zufallswert in [min, max] (inklusive) aus dem seeded PRNG. */
function randInt(w: WorldState, min: number, max: number): number {
  return min + Math.floor(nextRandom(w.rng) * (max - min + 1));
}

/** Setzt einen Spawn: eine Station + ein combatShip beim Owner, beide am selben Punkt. */
/** Wu-Abstand, um den combatShips beim Spawn von ihrer Station einwärts versetzt werden. */
const SHIP_SPAWN_OFFSET = 200;

function placeSpawn(w: WorldState, pos: Vec2, owner: number, team: number): void {
  addEntity(w, {
    kind: 'station',
    pos: { x: pos.x, y: pos.y },
    vel: { x: 0, y: 0 },
    owner,
    team,
    hp: STATS.station.hp,
    maxHp: STATS.station.maxHp,
    store: { iron: 100 },
    queue: [],
  });
  // Schiff 200 wu einwärts von der Station, damit feindliche Angreifer die Station treffen
  // können, ohne sofort von beiden gleichzeitig (Station liegt im eigenen Feuer) beschossen
  // zu werden — macht Angriffe in Phase 1 mit einem Schiff ohne Massenbau lösbar.
  const len = Math.hypot(pos.x, pos.y);
  const shipPos: Vec2 = len > 0
    ? { x: pos.x + (-pos.x / len) * SHIP_SPAWN_OFFSET, y: pos.y + (-pos.y / len) * SHIP_SPAWN_OFFSET }
    : { x: pos.x, y: pos.y };
  addEntity(w, {
    kind: 'combatShip',
    pos: shipPos,
    vel: { x: 0, y: 0 },
    owner,
    team,
    hp: STATS.combatShip.hp,
    speed: STATS.combatShip.speed,
    sensorRadius: STATS.combatShip.sensorRadius,
    weapon: { ...STATS.combatShip.weapon },
    moveTarget: null,
  });
}

/**
 * Generiert die Karte in den (leeren) WorldState: zwei Spawns 180° gegenüber auf
 * r ≈ 0.8R mit seeded Winkel-Offset, dann endliche Eisen-Cluster via
 * Rejection-Sampling mit Mindestabstand (kein Überlappen, innerhalb R).
 *
 * Reihenfolge der Zufalls-Ziehungen ist fix (erst Spawn-Winkel, dann Cluster) —
 * damit ist die Erzeugung aus dem Seed vollständig deterministisch.
 */
export function generateMap(w: WorldState): void {
  const R = MAP.R;

  // --- 2 Spawns 180° gegenüber, seeded Winkel-Offset ------------------------
  const baseAngle = randRange(w, 0, Math.PI * 2);
  const spawnOwners: { owner: number; team: number }[] =
    w.players.length >= 2
      ? [
          { owner: w.players[0]!.id, team: w.players[0]!.team },
          { owner: w.players[1]!.id, team: w.players[1]!.team },
        ]
      : [
          { owner: 1, team: 1 },
          { owner: 2, team: 2 },
        ];

  for (let i = 0; i < 2; i++) {
    const angle = baseAngle + i * Math.PI; // exakt 180° auseinander
    const pos: Vec2 = {
      x: Math.cos(angle) * SPAWN_RADIUS,
      y: Math.sin(angle) * SPAWN_RADIUS,
    };
    placeSpawn(w, pos, spawnOwners[i]!.owner, spawnOwners[i]!.team);
  }

  // --- Endliche Eisen-Cluster via Rejection-Sampling ------------------------
  const a = MAP.asteroids;
  // Mindestabstand zwischen Asteroiden (kein Überlappen). Konservativ aus der
  // Cluster-Dichte abgeleitet; klein genug, dass perClusterMax in clusterRadius passt.
  const minDist = a.clusterRadius / 4;
  const minDistSq = minDist * minDist;
  // Asteroiden müssen mit Mindestabstand auch von den Spawns wegbleiben.
  const placed: Vec2[] = [];
  const spawnPositions: Vec2[] = [];
  for (const e of w.entities.values()) {
    if (e.kind === 'station') spawnPositions.push({ x: e.pos.x, y: e.pos.y });
  }

  const farEnough = (p: Vec2): boolean => {
    for (const q of placed) {
      const dx = p.x - q.x;
      const dy = p.y - q.y;
      if (dx * dx + dy * dy < minDistSq) return false;
    }
    for (const s of spawnPositions) {
      const dx = p.x - s.x;
      const dy = p.y - s.y;
      if (dx * dx + dy * dy < minDistSq) return false;
    }
    return true;
  };

  const insideR = (p: Vec2): boolean => p.x * p.x + p.y * p.y <= R * R;

  for (let c = 0; c < a.clusterCount; c++) {
    // Cluster-Zentrum so wählen, dass auch der Cluster-Rand innerhalb R bleibt.
    const centerR = randRange(w, 0, Math.max(0, R - a.clusterRadius));
    const centerAngle = randRange(w, 0, Math.PI * 2);
    const center: Vec2 = {
      x: Math.cos(centerAngle) * centerR,
      y: Math.sin(centerAngle) * centerR,
    };
    const perCluster = randInt(w, a.perClusterMin, a.perClusterMax);

    let placedInCluster = 0;
    // Begrenzte Versuche pro gewünschtem Asteroid (Rejection-Sampling), damit die
    // Schleife deterministisch terminiert, auch wenn der Cluster dicht wird.
    const maxAttempts = perCluster * 20;
    for (let attempt = 0; attempt < maxAttempts && placedInCluster < perCluster; attempt++) {
      const off = randRange(w, 0, a.clusterRadius);
      const offAngle = randRange(w, 0, Math.PI * 2);
      const p: Vec2 = {
        x: center.x + Math.cos(offAngle) * off,
        y: center.y + Math.sin(offAngle) * off,
      };
      if (!insideR(p)) continue;
      if (!farEnough(p)) continue;
      placed.push(p);
      placedInCluster++;
      addEntity(w, {
        kind: 'asteroid',
        pos: { x: p.x, y: p.y },
        vel: { x: 0, y: 0 },
        ore: STATS.asteroid.ore,
        oreMax: STATS.asteroid.oreMax,
      });
    }
  }
}
