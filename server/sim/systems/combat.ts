// server/sim/systems/combat.ts
// Pipeline-Schritt 4: Kampf (Auto-Hitscan, DIS-61). Ersetzt den DIS-57 No-op-Stub
// `combatSystem` — die Pipeline importiert AUSSCHLIESSLICH diese Implementierung
// (kein paralleler Pfad, Schritt-4-Position unverändert: Kampf VOR Wirtschaft,
// VOR Siegcheck).
//
// Automatischer Hitscan: nur `combatShip` hat eine `weapon`; pro Tick wählt jede
// bewaffnete Einheit deterministisch das nächste feindliche Ziel (anderes `team`)
// innerhalb `weapon.range` (Tie-Break kleinste `EntityId`). `cooldownTicks` läuft
// jeden Tick herunter; bei `0` trifft der Schuss (`target.hp -= weapon.damage`) und
// der Cooldown wird auf `fireRateTicks` zurückgesetzt. Stationen besitzen keine
// `weapon` (schießen nie), sind aber treffbar/zerstörbar. Jede Entity mit `hp <= 0`
// wird nach der Schuss-Phase via `removeEntity` entfernt (kein Respawn).
//
// Determinismus: Map wird in Insertion-Order iteriert; der explizite ID-Tie-Break
// macht die Zielwahl unabhängig von der Iterationsreihenfolge. Kein Math.random.
// Reflektierte Namen (weapon.{range,damage,fireRateTicks,cooldownTicks}, team, hp)
// NICHT umbenennen.

import type { CombatShip, Entity, Vec2, WorldState } from '../types.js';
import { removeEntity } from '../world.js';

/** Quadrierte Distanz zwischen zwei Punkten (kein sqrt nötig für Vergleiche). */
function distSq(a: Vec2, b: Vec2): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return dx * dx + dy * dy;
}

/** true, wenn die Entity ein `team`-Feld trägt (Station/Drohne/Schiff, nicht Asteroid). */
function hasTeam(e: Entity): e is Exclude<Entity, { kind: 'asteroid' }> {
  return e.kind !== 'asteroid';
}

/**
 * Wählt das nächste feindliche Ziel für ein bewaffnetes Schiff: anderes `team`,
 * innerhalb `weapon.range`, kleinste Distanz, Tie-Break kleinste `EntityId`.
 * Asteroiden (kein `team`) sind keine Ziele. Gibt null, wenn nichts in Reichweite.
 */
function pickTarget(w: WorldState, ship: CombatShip): Entity | null {
  const rangeSq = ship.weapon.range * ship.weapon.range;
  let best: Entity | null = null;
  let bestDistSq = Infinity;
  for (const e of w.entities.values()) {
    if (e === ship) continue;
    if (!hasTeam(e)) continue;
    if (e.team === ship.team) continue;
    const d = distSq(ship.pos, e.pos);
    if (d > rangeSq) continue;
    if (d < bestDistSq || (d === bestDistSq && (best === null || e.id < best.id))) {
      best = e;
      bestDistSq = d;
    }
  }
  return best;
}

/** Schritt 4 der Pipeline: Auto-Hitscan-Kampf. */
export function combatSystem(w: WorldState): void {
  // Schuss-Phase: jede bewaffnete Einheit feuert (Insertion-Order).
  for (const e of w.entities.values()) {
    if (e.kind !== 'combatShip') continue;
    fire(w, e);
  }

  // Zerstörungs-Phase: alles mit hp <= 0 entfernen (kein Respawn). Erst Ids
  // sammeln, dann löschen — die Map nicht während der Iteration mutieren.
  const dead: number[] = [];
  for (const e of w.entities.values()) {
    // Treffbar/zerstörbar ist alles mit hp — d.h. jede Nicht-Asteroid-Entity
    // (Station/MiningDrone/ScoutDrone/CombatShip). Über den `asteroid`-Ausschluss
    // statt einer Kind-Whitelist, damit neue hp-tragende Einheitentypen (z.B. die
    // Scout-Drohne, H1/DIS-90) nicht versehentlich unzerstörbar bleiben.
    if (e.kind !== 'asteroid' && e.hp <= 0) {
      dead.push(e.id);
    }
  }
  for (const id of dead) {
    removeEntity(w, id);
  }
}

/** Cooldown eines Schiffs herunterzählen und bei 0 das nächste Ziel treffen. */
function fire(w: WorldState, ship: CombatShip): void {
  if (ship.weapon.cooldownTicks > 0) {
    ship.weapon.cooldownTicks--;
    return;
  }
  const target = pickTarget(w, ship);
  if (target === null) return; // kein Ziel in Reichweite: bereit, hält cooldown bei 0
  if (target.kind === 'asteroid') return; // Asteroiden haben kein hp (defensiv; pickTarget filtert sie)
  target.hp -= ship.weapon.damage;
  ship.weapon.cooldownTicks = ship.weapon.fireRateTicks;
}
