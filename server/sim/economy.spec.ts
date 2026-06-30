// server/sim/economy.spec.ts
// Verifiziert DIS-60 (Pipeline-Schritt 5, Mining-Loop):
//  - eine Drohne durchläuft den vollen Loop idle→toField→mining→toHome→unloading
//    und das Stationslager (store.iron) wächst nach einem Zyklus,
//  - ein Asteroid mit endlichem ore depletiert und wird bei ore==0 entfernt,
//  - die Feldwahl ist deterministisch (Distanz, Tie-Break kleinste EntityId).
//
// Bewegung läuft über movementSystem (Schritt 3) VOR economy (Schritt 5); die
// Specs treiben die echte Pipeline via runTick, kein paralleler Pfad.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWorld, addEntity } from './world.js';
import { runTick } from './pipeline.js';
import { economySystem } from './systems/economy.js';
import { resetCommandIntake } from './commands.js';
import type { Asteroid, MiningDrone, Station, WorldState } from './types.js';

beforeEach(() => {
  resetCommandIntake();
});
afterEach(() => {
  resetCommandIntake();
});

/** Fügt eine Station am Punkt hinzu und gibt ihre Id zurück. */
function addStation(w: WorldState, x: number, y: number): number {
  return addEntity(w, {
    kind: 'station',
    pos: { x, y },
    vel: { x: 0, y: 0 },
    owner: 1,
    team: 1,
    hp: 1000,
    maxHp: 1000,
    store: { iron: 0 },
    queue: [],
  });
}

/** Fügt einen Asteroiden mit gegebenem ore-Vorrat hinzu. */
function addAsteroid(w: WorldState, x: number, y: number, ore: number): number {
  return addEntity(w, {
    kind: 'asteroid',
    pos: { x, y },
    vel: { x: 0, y: 0 },
    ore,
    oreMax: ore,
  });
}

/** Fügt eine Mining-Drohne (Start: idle) zur Heimstation hinzu. */
function addDrone(
  w: WorldState,
  x: number,
  y: number,
  homeStation: number,
  opts: { speed?: number; cargoCap?: number; miningRate?: number } = {},
): number {
  return addEntity(w, {
    kind: 'miningDrone',
    pos: { x, y },
    vel: { x: 0, y: 0 },
    owner: 1,
    team: 1,
    hp: 30,
    speed: opts.speed ?? 1.5,
    cargo: 0,
    cargoCap: opts.cargoCap ?? 50,
    miningRate: opts.miningRate ?? 2,
    sensorRadius: 120,
    homeStation,
    mineState: 'idle',
    targetField: null,
  });
}

describe('economySystem — voller Mining-Loop', () => {
  it('eine Drohne durchläuft den Loop und füllt das Stationslager (store.iron)', () => {
    const w = createWorld(1);
    const stationId = addStation(w, 0, 0);
    // Feld nahe genug, dass die Drohne in wenigen Ticks hin und zurück kommt.
    const asteroidId = addAsteroid(w, 10, 0, 500);
    // Hoher speed + cargoCap, damit ein Zyklus in begrenzten Ticks abschließt.
    const droneId = addDrone(w, 0, 0, stationId, { speed: 50, cargoCap: 20, miningRate: 5 });

    const station = w.entities.get(stationId) as Station;
    const drone = w.entities.get(droneId) as MiningDrone;

    expect(drone.mineState).toBe('idle');
    expect(station.store.iron).toBe(0);

    // Genug Ticks für einen vollen Zyklus (Hin, Minen, Zurück, Abladen).
    let ironGrew = false;
    for (let i = 0; i < 50; i++) {
      runTick(w);
      if (station.store.iron > 0) {
        ironGrew = true;
        break;
      }
    }

    expect(ironGrew).toBe(true);
    // Voller Frachtraum wurde abgeladen (cargoCap=20).
    expect(station.store.iron).toBe(20);
    // Nach dem Abladen ist die Fracht leer und die Drohne wieder im Loop.
    expect(drone.cargo).toBe(0);
  });
});

describe('economySystem — Asteroid depletiert und wird entfernt', () => {
  it('ein endliches Feld läuft auf ore==0 und wird via removeEntity entfernt', () => {
    const w = createWorld(2);
    const stationId = addStation(w, 0, 0);
    // Kleiner Erzvorrat, große Fracht: die Drohne räumt das Feld leer.
    const asteroidId = addAsteroid(w, 5, 0, 7);
    addDrone(w, 0, 0, stationId, { speed: 50, cargoCap: 100, miningRate: 5 });

    expect((w.entities.get(asteroidId) as Asteroid).ore).toBe(7);

    // Treibe bis das Feld weg ist (oder Abbruch).
    let removed = false;
    for (let i = 0; i < 50; i++) {
      runTick(w);
      if (!w.entities.has(asteroidId)) {
        removed = true;
        break;
      }
    }

    expect(removed).toBe(true);
    expect(w.entities.has(asteroidId)).toBe(false);
    // Der gesamte Erzvorrat landet (über Fracht) schließlich im Lager.
    const station = w.entities.get(stationId) as Station;
    // mehr Ticks, falls Abladen noch aussteht.
    for (let i = 0; i < 50 && station.store.iron < 7; i++) runTick(w);
    expect(station.store.iron).toBe(7);
  });
});

describe('economySystem — Heimatstation zerstört (F-031: Ausweichziel statt Dauer-Hänger)', () => {
  it('eine Drohne im Zustand toHome weicht deterministisch auf eine überlebende eigene Station aus', () => {
    const w = createWorld(5);
    const home = addStation(w, 0, 0);
    const fallback = addStation(w, 200, 0); // zweite eigene Station (Owner 1)
    const droneId = addDrone(w, 100, 0, home);
    const drone = w.entities.get(droneId) as MiningDrone;
    drone.mineState = 'toHome';
    drone.cargo = 10;

    w.entities.delete(home); // Heimatstation zerstören

    economySystem(w);
    // Auf die überlebende eigene Station ausgewichen, weiter auf dem Heimweg.
    expect(drone.homeStation).toBe(fallback);
    expect(drone.mineState).toBe('toHome');
  });

  it('ohne überlebende eigene Station beendet die Drohne den Heimweg (idle statt Dauer-Hänger)', () => {
    const w = createWorld(6);
    const home = addStation(w, 0, 0);
    const droneId = addDrone(w, 100, 0, home);
    const drone = w.entities.get(droneId) as MiningDrone;
    drone.mineState = 'toHome';
    drone.cargo = 10;

    w.entities.delete(home);

    economySystem(w);
    expect(drone.mineState).toBe('idle');
  });
});

describe('economySystem — deterministische Feldwahl', () => {
  it('wählt das nächste Feld nach Distanz', () => {
    const w = createWorld(3);
    const stationId = addStation(w, 0, 0);
    const far = addAsteroid(w, 100, 0, 500);
    const near = addAsteroid(w, 10, 0, 500);
    const droneId = addDrone(w, 0, 0, stationId);

    // Ein economy-Schritt (idle→toField) wählt das nähere Feld.
    economySystem(w);
    const drone = w.entities.get(droneId) as MiningDrone;
    expect(drone.mineState).toBe('toField');
    expect(drone.targetField).toBe(near);
    expect(drone.targetField).not.toBe(far);
  });

  it('bei gleicher Distanz gewinnt die kleinste EntityId', () => {
    const w = createWorld(4);
    const stationId = addStation(w, 0, 0);
    // Zwei Felder exakt gleich weit (gespiegelt), unterschiedliche IDs.
    const firstId = addAsteroid(w, 0, 10, 500); // kleinere ID
    const secondId = addAsteroid(w, 0, -10, 500); // gleiche Distanz, größere ID
    const droneId = addDrone(w, 0, 0, stationId);

    economySystem(w);
    const drone = w.entities.get(droneId) as MiningDrone;
    expect(drone.targetField).toBe(Math.min(firstId, secondId));
    expect(drone.targetField).toBe(firstId);
  });
});
