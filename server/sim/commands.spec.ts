// server/sim/commands.spec.ts
// E1/DIS-84: Echte Netz-Latenz in `computeArrival` (A2-Routing) + scharfgeschalteter
// Command-LWW-Guard. Verifiziert, dass (a) bei nicht-trivialer Distanz
// `computeArrival > sendTick` und >= sendTick + MIN_LATENCY_TICKS gilt, und (b) ein
// nach einem neueren Command ankommender ALTER Command (kleinere version) verworfen
// wird, weil Befehle jetzt gestaffelt ankommen.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWorld, addEntity } from './world.js';
import { applyCommands, computeArrival, resetCommandIntake, type Command } from './commands.js';
import { COMMS_CONFIG } from './config.js';
import type { CombatShip, Station, WorldState } from './types.js';

beforeEach(() => {
  resetCommandIntake();
});
afterEach(() => {
  resetCommandIntake();
});

/** Fügt eine Station eines Owners an einer Position hinzu und gibt ihre Id zurück. */
function addStation(w: WorldState, owner: number, x: number, y: number): number {
  return addEntity(w, {
    kind: 'station',
    pos: { x, y },
    vel: { x: 0, y: 0 },
    owner,
    team: owner,
    hp: 1000,
    maxHp: 1000,
    store: { iron: 0 },
    queue: [],
  } as Omit<Station, 'id'>);
}

/** Fügt ein CombatShip eines Owners an einer Position hinzu und gibt seine Id zurück. */
function addShip(w: WorldState, owner: number, x: number, y: number): number {
  return addEntity(w, {
    kind: 'combatShip',
    pos: { x, y },
    vel: { x: 0, y: 0 },
    owner,
    team: owner,
    hp: 120,
    speed: 2,
    sensorRadius: 200,
    weapon: { range: 80, damage: 8, fireRateTicks: 30, cooldownTicks: 0 },
    moveTarget: null,
  } as Omit<CombatShip, 'id'>);
}

describe('computeArrival — echte Netz-Latenz (E1/DIS-84)', () => {
  it('liefert bei nicht-trivialer Distanz arrivalTick > sendTick und >= sendTick + MIN_LATENCY', () => {
    const w = createWorld(1);
    // Aktive Station (kleinste Id von Owner 1) im Ursprung, weit entferntes Ziel-Schiff.
    const station = addStation(w, 1, 0, 0);
    const ship = addShip(w, 1, 5000, 0); // große Distanz → Pfadkosten >> MIN_LATENCY

    const sendTick = 10;
    const cmd: Command = {
      type: 'move',
      player: 1,
      entity: ship,
      to: { x: 5000, y: 0 },
      sendTick,
      version: 1,
    };

    const arrival = computeArrival(w, sendTick, cmd);
    expect(arrival).toBeGreaterThan(sendTick);
    expect(arrival).toBeGreaterThanOrEqual(sendTick + COMMS_CONFIG.MIN_LATENCY_TICKS);
    // Bei dieser Distanz ist die echte Pfadlatenz strikt größer als die Mindestlatenz.
    expect(arrival - sendTick).toBeGreaterThan(COMMS_CONFIG.MIN_LATENCY_TICKS);
    // Station nur als Sende-Quelle benutzt; keine ungewollte Mutation.
    expect(w.entities.get(station)?.kind).toBe('station');
  });

  it('hängt selbst ohne auflösbaren Pfad mindestens MIN_LATENCY_TICKS an (nie instant)', () => {
    const w = createWorld(2);
    // Kein Sender-Station für Owner 1 → Pfadkosten 0, Mindestlatenz greift.
    const cmd: Command = {
      type: 'move',
      player: 1,
      entity: 999,
      to: { x: 0, y: 0 },
      sendTick: 4,
      version: 1,
    };
    expect(computeArrival(w, 4, cmd)).toBe(4 + COMMS_CONFIG.MIN_LATENCY_TICKS);
  });
});

describe('Command-LWW-Guard feuert bei gestaffelter Ankunft (E1/DIS-84)', () => {
  it('verwirft einen nach einem neueren Command ankommenden ALTEN Command (kleinere version)', () => {
    const w = createWorld(3);
    addStation(w, 1, 0, 0); // Sende-Quelle für Owner 1
    const ship = addShip(w, 1, 1000, 0);

    // Neuerer Command (version 5) zuerst senden; bis zur Ankunft vorrücken & anwenden.
    const newer: Command = {
      type: 'move',
      player: 1,
      entity: ship,
      to: { x: 100, y: 0 },
      sendTick: w.tick,
      version: 5,
    };
    const newerArrival = computeArrival(w, newer.sendTick, newer);
    w.commands.push(newer);
    applyCommands(w); // eingeplant
    w.tick = newerArrival;
    applyCommands(w); // angekommen & angewandt
    expect((w.entities.get(ship) as CombatShip).moveTarget).toEqual({ x: 100, y: 0 });

    // Danach ein ÄLTERER Command (version 3) — kommt NACH dem neueren an und muss
    // vom LWW-Guard verworfen werden (kein Überschreiben des Move-Ziels).
    const older: Command = {
      type: 'move',
      player: 1,
      entity: ship,
      to: { x: -999, y: 0 },
      sendTick: w.tick,
      version: 3,
    };
    const olderArrival = computeArrival(w, older.sendTick, older);
    w.commands.push(older);
    applyCommands(w);
    w.tick = olderArrival;
    applyCommands(w);

    // Move-Ziel bleibt beim neueren Command — alter Command verworfen.
    expect((w.entities.get(ship) as CombatShip).moveTarget).toEqual({ x: 100, y: 0 });
  });
});
