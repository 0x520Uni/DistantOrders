// server/sim/combat.spec.ts
// Verifiziert DIS-61 (Pipeline-Schritt 4, Auto-Hitscan-Kampf):
//  - ein combatShip in Reichweite reduziert die hp eines Feindes gemäß
//    damage/fireRateTicks (Cooldown-Takt),
//  - eine Entity mit hp <= 0 wird entfernt (kein Respawn),
//  - eine gegnerische Station ist zerstörbar und schießt NICHT zurück,
//  - die Zielwahl ist deterministisch (nächstes, Tie-Break kleinste EntityId).
//
// Die Specs treiben combatSystem direkt (Schritt 4 isoliert); kein paralleler Pfad.

import { describe, expect, it } from 'vitest';
import { createWorld, addEntity } from './world.js';
import { combatSystem } from './systems/combat.js';
import type { CombatShip, Station, WorldState } from './types.js';

/** Fügt ein combatShip hinzu; weapon-Felder explizit (T4-Vertrag). */
function addShip(
  w: WorldState,
  x: number,
  y: number,
  team: number,
  weapon: { range: number; damage: number; fireRateTicks: number; cooldownTicks: number },
  hp = 100,
): number {
  return addEntity(w, {
    kind: 'combatShip',
    pos: { x, y },
    vel: { x: 0, y: 0 },
    owner: team,
    team,
    hp,
    speed: 1,
    sensorRadius: 200,
    weapon,
    moveTarget: null,
  });
}

/** Fügt eine gegnerische Scout-Drohne hinzu (kein weapon; treffbar/zerstörbar). */
function addScout(w: WorldState, x: number, y: number, team: number, hp = 25): number {
  return addEntity(w, {
    kind: 'scoutDrone',
    pos: { x, y },
    vel: { x: 0, y: 0 },
    owner: team,
    team,
    hp,
    speed: 2.5,
    sensorRadius: 240,
    homeStation: 0,
    mode: 'perimeter',
    patrolAngle: 0,
  });
}

/** Fügt eine Station (kein weapon) hinzu. */
function addStation(w: WorldState, x: number, y: number, team: number, hp = 100): number {
  return addEntity(w, {
    kind: 'station',
    pos: { x, y },
    vel: { x: 0, y: 0 },
    owner: team,
    team,
    hp,
    maxHp: hp,
    store: { iron: 0 },
    queue: [],
  });
}

describe('combatSystem (Auto-Hitscan, DIS-61)', () => {
  it('reduziert die hp eines Feindes in Reichweite gemäß damage/fireRateTicks', () => {
    const w = createWorld(1);
    // cooldown startet bei 0 → feuert in Tick 0, dann fireRateTicks=3 Cooldown.
    addShip(w, 0, 0, 1, { range: 50, damage: 10, fireRateTicks: 3, cooldownTicks: 0 });
    const enemyId = addShip(w, 10, 0, 2, { range: 50, damage: 0, fireRateTicks: 3, cooldownTicks: 999 });

    const enemy = () => w.entities.get(enemyId) as CombatShip;

    combatSystem(w); // tick 0: cooldown==0 → Treffer (hp 100→90), cooldown=3
    expect(enemy().hp).toBe(90);
    combatSystem(w); // cooldown 3→2, kein Schuss
    expect(enemy().hp).toBe(90);
    combatSystem(w); // 2→1
    combatSystem(w); // 1→0
    expect(enemy().hp).toBe(90);
    combatSystem(w); // cooldown==0 → zweiter Treffer (90→80)
    expect(enemy().hp).toBe(80);
  });

  it('ein Ziel außerhalb der Reichweite wird nicht getroffen', () => {
    const w = createWorld(1);
    addShip(w, 0, 0, 1, { range: 50, damage: 10, fireRateTicks: 3, cooldownTicks: 0 });
    const enemyId = addStation(w, 1000, 0, 2);
    combatSystem(w);
    expect((w.entities.get(enemyId) as Station).hp).toBe(100);
  });

  it('eine Entity mit hp <= 0 wird entfernt (kein Respawn)', () => {
    const w = createWorld(1);
    addShip(w, 0, 0, 1, { range: 50, damage: 100, fireRateTicks: 3, cooldownTicks: 0 });
    const enemyId = addShip(w, 5, 0, 2, { range: 50, damage: 0, fireRateTicks: 3, cooldownTicks: 999 }, 100);

    combatSystem(w); // 100 - 100 = 0 → entfernt
    expect(w.entities.has(enemyId)).toBe(false);

    // Kein Respawn: weitere Ticks bringen die Entity nicht zurück.
    combatSystem(w);
    combatSystem(w);
    expect(w.entities.has(enemyId)).toBe(false);
  });

  it('F-009: eine gegnerische Scout-Drohne mit hp <= 0 wird zerstört (keine Kind-Whitelist-Lücke)', () => {
    // Regression: die Zerstörungs-Phase darf nicht über eine Kind-Whitelist gehen,
    // die scoutDrone (DIS-90/H1) auslässt — sonst bliebe ein totgeschossener Scout
    // unzerstörbar in der Welt.
    const w = createWorld(1);
    addShip(w, 0, 0, 1, { range: 50, damage: 100, fireRateTicks: 3, cooldownTicks: 0 }, 100);
    const scoutId = addScout(w, 5, 0, 2, /*hp*/ 25); // Feind-Scout in Reichweite

    combatSystem(w); // 25 - 100 <= 0 → muss entfernt werden
    expect(w.entities.has(scoutId)).toBe(false);

    // Kein Respawn.
    combatSystem(w);
    expect(w.entities.has(scoutId)).toBe(false);
  });

  it('eine gegnerische Station ist zerstörbar und schießt nicht zurück', () => {
    const w = createWorld(1);
    const shipId = addShip(w, 0, 0, 1, { range: 50, damage: 100, fireRateTicks: 3, cooldownTicks: 0 }, 100);
    const stationId = addStation(w, 10, 0, 2, 100);

    combatSystem(w);
    // Station hat keine weapon → kann nicht feuern; das Schiff bleibt unversehrt.
    expect((w.entities.get(shipId) as CombatShip).hp).toBe(100);
    // Station getroffen (100 - 100 = 0) → zerstört.
    expect(w.entities.has(stationId)).toBe(false);
  });

  it('Zielwahl deterministisch: nächstes Ziel, Tie-Break kleinste EntityId', () => {
    // Zwei gleich weit entfernte Feinde: das mit kleinerer EntityId wird getroffen.
    const w = createWorld(1);
    addShip(w, 0, 0, 1, { range: 100, damage: 10, fireRateTicks: 3, cooldownTicks: 0 });
    const nearTieA = addStation(w, 10, 0, 2, 100); // kleinere Id, gleiche Distanz
    const nearTieB = addStation(w, -10, 0, 2, 100); // größere Id, gleiche Distanz
    const far = addStation(w, 50, 0, 2, 100); // weiter weg

    combatSystem(w);
    expect((w.entities.get(nearTieA) as Station).hp).toBe(90); // Tie-Break: kleinste Id getroffen
    expect((w.entities.get(nearTieB) as Station).hp).toBe(100);
    expect((w.entities.get(far) as Station).hp).toBe(100);
  });

  it('nächstes vor weiterem Ziel (Distanz schlägt Insertion-Order)', () => {
    const w = createWorld(1);
    addShip(w, 0, 0, 1, { range: 100, damage: 10, fireRateTicks: 3, cooldownTicks: 0 });
    const farFirst = addStation(w, 80, 0, 2, 100); // zuerst eingefügt, aber weiter
    const nearSecond = addStation(w, 5, 0, 2, 100); // später eingefügt, aber näher

    combatSystem(w);
    expect((w.entities.get(nearSecond) as Station).hp).toBe(90);
    expect((w.entities.get(farFirst) as Station).hp).toBe(100);
  });
});
