// server/sim/systems/sensors.spec.ts
// Verifiziert DIS-77 (Pipeline-Schritt 7, Sensor-Anteil):
//  - eine Einheit, die in den Sensor-Radius einer anderen eintritt, erscheint in
//    deren lokaler Kontaktliste (NEU),
//  - bleibt sie im Radius, bleibt sie Kontakt (BESTEHEND, firstTick stabil),
//  - verlässt sie den Radius, wird sie als VERLOREN markiert (aus contacts raus,
//    in sensors.lost dieses Ticks),
//  - die Kontaktmenge ist deterministisch (unabhängig von Insertion-Order).
//
// Die Specs treiben sensorSystem direkt (Schritt 7 isoliert); kein paralleler Pfad.

import { describe, expect, it } from 'vitest';
import { createWorld, addEntity } from './../world.js';
import { sensorSystem } from './sensors.js';
import type { CombatShip, WorldState } from './../types.js';

/** Fügt ein combatShip mit gegebenem Sensor-Radius hinzu. */
function addShip(w: WorldState, x: number, y: number, team: number, sensorRadius = 100): number {
  return addEntity(w, {
    kind: 'combatShip',
    pos: { x, y },
    vel: { x: 0, y: 0 },
    owner: team,
    team,
    hp: 100,
    speed: 1,
    sensorRadius,
    weapon: { range: 50, damage: 0, fireRateTicks: 30, cooldownTicks: 0 },
    moveTarget: null,
  });
}

function ship(w: WorldState, id: number): CombatShip {
  const e = w.entities.get(id);
  if (!e || e.kind !== 'combatShip') throw new Error('not a ship');
  return e;
}

describe('sensorSystem (lokale Kontaktliste, DIS-77)', () => {
  it('erfasst eine Einheit, die in den Radius eintritt, als neuen Kontakt', () => {
    const w = createWorld(1);
    const observer = addShip(w, 0, 0, 1, 100);
    const target = addShip(w, 50, 0, 2, 100); // innerhalb 100

    sensorSystem(w);

    const sensors = ship(w, observer).sensors;
    expect(sensors).toBeDefined();
    expect(sensors!.contacts.has(target)).toBe(true);
    const c = sensors!.contacts.get(target)!;
    expect(c.id).toBe(target);
    expect(c.firstTick).toBe(w.tick);
    expect(c.lastTick).toBe(w.tick);
  });

  it('hält einen bestehenden Kontakt und erhält firstTick über mehrere Ticks', () => {
    const w = createWorld(1);
    const observer = addShip(w, 0, 0, 1, 100);
    const target = addShip(w, 50, 0, 2, 100);

    sensorSystem(w); // tick 0 erfasst
    const firstTick = ship(w, observer).sensors!.contacts.get(target)!.firstTick;

    w.tick = 5; // weiterer Tick, Ziel bleibt im Radius
    sensorSystem(w);

    const c = ship(w, observer).sensors!.contacts.get(target)!;
    expect(c.firstTick).toBe(firstTick); // unverändert (bestehender Kontakt)
    expect(c.lastTick).toBe(5); // aktualisiert
  });

  it('markiert eine Einheit, die den Radius verlässt, als verloren', () => {
    const w = createWorld(1);
    const observer = addShip(w, 0, 0, 1, 100);
    const target = addShip(w, 50, 0, 2, 100); // innerhalb

    sensorSystem(w);
    expect(ship(w, observer).sensors!.contacts.has(target)).toBe(true);

    // Ziel bewegt sich aus dem Radius (Distanz 200 > 100).
    const t = w.entities.get(target)!;
    t.pos.x = 200;
    w.tick = 1;
    sensorSystem(w);

    const sensors = ship(w, observer).sensors!;
    expect(sensors.contacts.has(target)).toBe(false); // nicht mehr aktiver Kontakt
    expect(sensors.lost.map((c) => c.id)).toContain(target); // diesen Tick verloren
  });

  it('lost wird pro Tick frisch befüllt (transient)', () => {
    const w = createWorld(1);
    const observer = addShip(w, 0, 0, 1, 100);
    const target = addShip(w, 50, 0, 2, 100);

    sensorSystem(w);
    w.entities.get(target)!.pos.x = 200;
    w.tick = 1;
    sensorSystem(w);
    expect(ship(w, observer).sensors!.lost.length).toBe(1);

    // Folge-Tick ohne neuen Verlust → lost leer.
    w.tick = 2;
    sensorSystem(w);
    expect(ship(w, observer).sensors!.lost.length).toBe(0);
  });

  it('erfasst exakt die Einheiten im Radius (Geometrie, deterministisch)', () => {
    const w = createWorld(1);
    const observer = addShip(w, 0, 0, 1, 100);
    const inA = addShip(w, 40, 0, 2, 100); // Distanz 40  → drin
    const inB = addShip(w, 0, 90, 2, 100); // Distanz 90  → drin
    const out = addShip(w, 150, 0, 2, 100); // Distanz 150 → draußen

    sensorSystem(w);

    const keys = Array.from(ship(w, observer).sensors!.contacts.keys()).sort((a, b) => a - b);
    expect(keys).toEqual([inA, inB].sort((a, b) => a - b));
    expect(keys).not.toContain(out);
    expect(keys).not.toContain(observer); // sich selbst nie erfassen
  });

  it('liefert bei wiederholtem Lauf identische Kontaktmengen (reproduzierbar)', () => {
    const build = (): WorldState => {
      const w = createWorld(1);
      addShip(w, 0, 0, 1, 100);
      addShip(w, 40, 0, 2, 100);
      addShip(w, -40, 0, 2, 100);
      addShip(w, 0, 40, 2, 100);
      sensorSystem(w);
      return w;
    };
    const norm = (w: WorldState) =>
      JSON.stringify(
        Array.from(w.entities.values())
          .filter((e): e is CombatShip => e.kind === 'combatShip')
          .map((e) => [e.id, Array.from(e.sensors!.contacts.keys()).sort((a, b) => a - b)]),
      );
    expect(norm(build())).toBe(norm(build()));
  });
});
