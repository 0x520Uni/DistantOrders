// server/sim/production.spec.ts
// Verifiziert DIS-62 (Produktion / Build-Queue):
//  - ein `build`-Command zieht Eisen ab und legt einen BuildOrder in station.queue
//    (nur wenn die Kosten gedeckt sind),
//  - nach `remainingTicks` spawnt die korrekte Einheit (miningDrone/combatShip)
//    beim Owner an der Stationsposition und der Queue-Eintrag verschwindet,
//  - ein Bau ohne ausreichendes Eisen wird NICHT eingereiht (kein Abzug).
//
// Getrieben über den echten Command-Intake (w.commands → applyCommands, Schritt 1)
// und die echte Pipeline (runTick); kein paralleler Pfad. Seit E1/DIS-84 ist die
// Netz-Latenz scharf: ein eingestellter Command wird NICHT im selben Tick angewandt,
// sondern erst nach mindestens MIN_LATENCY_TICKS (die runTick-Schleifen absorbieren
// das; der Direkt-Intake-Test rückt explizit bis zur Ankunft vor).

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWorld, addEntity } from './world.js';
import { runTick } from './pipeline.js';
import { applyCommands, resetCommandIntake } from './commands.js';
import type { Command } from './commands.js';
import { BUILD_COST, BUILD_TIME_TICKS, COMMS_CONFIG, STATS } from './config.js';
import type { CombatShip, MiningDrone, Station, WorldState } from './types.js';

beforeEach(() => {
  resetCommandIntake();
});
afterEach(() => {
  resetCommandIntake();
});

/** Fügt eine Station mit gegebenem Eisenvorrat hinzu und gibt ihre Id zurück. */
function addStation(w: WorldState, iron: number, owner = 1, team = 1): number {
  return addEntity(w, {
    kind: 'station',
    pos: { x: 100, y: 50 },
    vel: { x: 0, y: 0 },
    owner,
    team,
    hp: 1000,
    maxHp: 1000,
    store: { iron },
    queue: [],
  });
}

/** Baut einen `build`-Command. */
function buildCommand(
  station: number,
  unit: 'miningDrone' | 'combatShip',
  opts: { player?: number; sendTick?: number; version?: number } = {},
): Command {
  return {
    type: 'build',
    player: opts.player ?? 1,
    station,
    unit,
    sendTick: opts.sendTick ?? 0,
    version: opts.version ?? 1,
  };
}

describe('Produktion — build-Command reiht ein und zieht Eisen ab', () => {
  it('leistbarer build zieht Eisen ab und legt einen BuildOrder in station.queue', () => {
    const w = createWorld(1);
    const stationId = addStation(w, 200);
    w.commands.push(buildCommand(stationId, 'miningDrone'));

    // E1/DIS-84: echte Latenz aktiv → der Command (Station→eigene Station) kommt erst
    // nach MIN_LATENCY_TICKS an, nicht im selben Tick. Schritt 1 plant ein, dann bis
    // zur Ankunft vorrücken und erneut anwenden.
    applyCommands(w); // tick 0: eingeplant
    w.tick += COMMS_CONFIG.MIN_LATENCY_TICKS;
    applyCommands(w); // angekommen & angewandt

    const station = w.entities.get(stationId) as Station;
    expect(station.store.iron).toBe(200 - BUILD_COST.miningDrone.iron);
    expect(station.queue).toHaveLength(1);
    const order = station.queue[0]!;
    expect(order.unit).toBe('miningDrone');
    expect(order.remainingTicks).toBe(BUILD_TIME_TICKS.miningDrone);
    expect(order.cost).toEqual({ iron: BUILD_COST.miningDrone.iron });
  });
});

describe('Produktion — Fertigstellung spawnt die Einheit beim Owner', () => {
  it('nach remainingTicks spawnt eine miningDrone beim Owner und der Eintrag verschwindet', () => {
    const w = createWorld(2);
    const stationId = addStation(w, 200, 7, 3);
    w.commands.push(buildCommand(stationId, 'miningDrone'));

    const station = w.entities.get(stationId) as Station;

    const droneCountBefore = [...w.entities.values()].filter((e) => e.kind === 'miningDrone').length;
    expect(droneCountBefore).toBe(0);

    // Genug Ticks, um den Bau abzuschließen (Intake im ersten runTick reiht ein).
    for (let i = 0; i < BUILD_TIME_TICKS.miningDrone + 2; i++) runTick(w);

    expect(station.queue).toHaveLength(0);
    const drones = [...w.entities.values()].filter(
      (e): e is MiningDrone => e.kind === 'miningDrone',
    );
    expect(drones).toHaveLength(1);
    const drone = drones[0]!;
    expect(drone.owner).toBe(7);
    expect(drone.team).toBe(3);
    expect(drone.homeStation).toBe(stationId);
    expect(drone.mineState).toBe('idle');
    // Beim Owner an der Stationsposition gespawnt.
    expect(drone.pos).toEqual({ x: station.pos.x, y: station.pos.y });
    expect(drone.cargoCap).toBe(STATS.miningDrone.cargoCap);
  });

  it('nach remainingTicks spawnt ein combatShip mit gefülltem weapon aus config', () => {
    const w = createWorld(3);
    const stationId = addStation(w, 500, 2, 4);
    w.commands.push(buildCommand(stationId, 'combatShip'));

    const station = w.entities.get(stationId) as Station;

    for (let i = 0; i < BUILD_TIME_TICKS.combatShip + 2; i++) runTick(w);

    expect(station.queue).toHaveLength(0);
    const ships = [...w.entities.values()].filter(
      (e): e is CombatShip => e.kind === 'combatShip',
    );
    expect(ships).toHaveLength(1);
    const ship = ships[0]!;
    expect(ship.owner).toBe(2);
    expect(ship.team).toBe(4);
    expect(ship.pos).toEqual({ x: station.pos.x, y: station.pos.y });
    expect(ship.weapon).toEqual({
      range: STATS.combatShip.weapon.range,
      damage: STATS.combatShip.weapon.damage,
      fireRateTicks: STATS.combatShip.weapon.fireRateTicks,
      cooldownTicks: STATS.combatShip.weapon.cooldownTicks,
    });
  });
});

describe('Produktion — unbezahlbarer Bau wird nicht eingereiht', () => {
  it('build ohne ausreichendes Eisen reiht nichts ein und zieht nichts ab', () => {
    const w = createWorld(4);
    // Weniger Eisen als die miningDrone kostet.
    const stationId = addStation(w, BUILD_COST.miningDrone.iron - 1);
    w.commands.push(buildCommand(stationId, 'miningDrone'));

    applyCommands(w);

    const station = w.entities.get(stationId) as Station;
    expect(station.queue).toHaveLength(0);
    // Eisen unverändert (kein Abzug bei abgelehntem Bau).
    expect(station.store.iron).toBe(BUILD_COST.miningDrone.iron - 1);
  });
});
