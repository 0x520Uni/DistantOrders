// server/sim/pipeline.spec.ts
// Verifiziert DIS-57: feste Pipeline-Reihenfolge + tick++, Command-Intake über die
// generische Queue (arrivalTick == sendTick bei Latenz 0), drainDue-Ordering und
// den Last-Write-Wins-Guard.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWorld } from './world.js';
import { runTick, systems } from './pipeline.js';
import {
  applyCommands,
  computeArrival,
  drainDue,
  resetCommandIntake,
  schedule,
  type Command,
  type MessagePayload,
} from './commands.js';
import type { CombatShip, WorldState } from './types.js';
import { COMMS_CONFIG } from './config.js';

beforeEach(() => {
  resetCommandIntake();
});
afterEach(() => {
  resetCommandIntake();
});

/** Fügt ein steuerbares CombatShip hinzu und gibt seine Id zurück. */
function addShip(w: WorldState): number {
  const id = w.nextId++;
  const ship: CombatShip = {
    id,
    kind: 'combatShip',
    pos: { x: 0, y: 0 },
    vel: { x: 0, y: 0 },
    owner: 1,
    team: 1,
    hp: 120,
    speed: 2,
    sensorRadius: 200,
    weapon: { range: 80, damage: 8, fireRateTicks: 30, cooldownTicks: 0 },
    moveTarget: null,
  };
  w.entities.set(id, ship);
  return id;
}

describe('runTick — Pipeline-Reihenfolge', () => {
  it('ruft die 8 Systeme in fester Reihenfolge und erhöht tick um 1', () => {
    const w = createWorld(42);
    const calls: string[] = [];
    const original = { ...systems };
    const keys = [
      'applyCommands',
      'unitsAndOrders',
      'movementSystem',
      'combatSystem',
      'economySystem',
      'messageQueueSystem',
      'sensorSystem',
      'victorySystem',
    ] as const;
    for (const k of keys) {
      systems[k] = () => {
        calls.push(k);
      };
    }
    try {
      const before = w.tick;
      runTick(w);
      expect(calls).toEqual([
        'applyCommands',
        'unitsAndOrders',
        'movementSystem',
        'combatSystem',
        'economySystem',
        'messageQueueSystem',
        'sensorSystem',
        'victorySystem',
      ]);
      expect(w.tick).toBe(before + 1);
    } finally {
      Object.assign(systems, original);
    }
  });

  it('platziert sensorSystem als Schritt 7 — zwischen messageQueue und victory', () => {
    const w = createWorld(7);
    const calls: string[] = [];
    const original = { ...systems };
    for (const k of Object.keys(systems) as (keyof typeof systems)[]) {
      systems[k] = () => {
        calls.push(k);
      };
    }
    try {
      runTick(w);
      const queueIdx = calls.indexOf('messageQueueSystem');
      const sensorIdx = calls.indexOf('sensorSystem');
      const victoryIdx = calls.indexOf('victorySystem');
      expect(queueIdx).toBeGreaterThanOrEqual(0);
      expect(sensorIdx).toBe(queueIdx + 1);
      expect(victoryIdx).toBe(sensorIdx + 1);
    } finally {
      Object.assign(systems, original);
    }
  });
});

describe('Message-Queue-Primitive', () => {
  it('computeArrival hängt mindestens MIN_LATENCY_TICKS an (kein instant)', () => {
    // E1/DIS-84: echte Latenz aktiv. Ohne auflösbare Sende-Station/Pfad fällt die
    // Latenz auf die Mindestlatenz zurück — nie 0, kein Befehl im selben Tick.
    const w = createWorld(1);
    const cmd: Command = {
      type: 'move',
      player: 1,
      entity: 99,
      to: { x: 0, y: 0 },
      sendTick: 0,
      version: 1,
    };
    expect(computeArrival(w, 0, cmd)).toBe(0 + COMMS_CONFIG.MIN_LATENCY_TICKS);
    expect(computeArrival(w, 17, { ...cmd, sendTick: 17 })).toBe(17 + COMMS_CONFIG.MIN_LATENCY_TICKS);
  });

  it('drainDue liefert fällige Einträge in (arrivalTick, seq)-Reihenfolge', () => {
    const w = createWorld(1);
    const p = (n: number): MessagePayload => ({
      kind: 'command',
      command: { type: 'move', player: 1, entity: n, to: { x: n, y: 0 }, sendTick: 0, version: 1 },
    });
    // Out-of-order eingeplant; gleicher arrivalTick → seq entscheidet.
    schedule(w, p(30), 3);
    schedule(w, p(10), 1);
    schedule(w, p(11), 1); // gleicher Tick wie p(10), aber später eingeplant → höhere seq
    schedule(w, p(20), 2);

    const due = drainDue(w, 1);
    const entities = due.map((d) =>
      d.kind === 'command' && d.command.type === 'move' ? d.command.entity : -1,
    );
    expect(entities).toEqual([10, 11]); // beide bei arrivalTick 1, in seq-Reihenfolge
    // Spätere Ticks bleiben in der Queue.
    expect(w.messageQueue.map((m) => m.arrivalTick)).toEqual([2, 3]);
  });
});

describe('Command-Intake', () => {
  it('spielt ein move-Command über die Queue ein, wirksam erst nach der Netz-Latenz', () => {
    const w = createWorld(7);
    const ship = addShip(w);
    const cmd: Command = {
      type: 'move',
      player: 1,
      entity: ship,
      to: { x: 50, y: 60 },
      sendTick: w.tick,
      version: 1,
    };
    w.commands.push(cmd);

    // E1/DIS-84: echte Latenz aktiv → NICHT im selben Tick wirksam. Ohne Sende-
    // Station fällt die Latenz auf MIN_LATENCY_TICKS, der Command kommt 1 Tick
    // später an.
    applyCommands(w); // tick 0: eingeplant (arrivalTick = 0 + MIN_LATENCY_TICKS), noch nicht zugestellt.
    expect((w.entities.get(ship) as CombatShip).moveTarget).toBeNull();
    expect(w.commands.length).toBe(0); // intake geleert
    expect(w.messageQueue.length).toBe(1); // unterwegs in der Queue

    // Tick vorrücken bis zur Ankunft → jetzt wirksam.
    w.tick += COMMS_CONFIG.MIN_LATENCY_TICKS;
    applyCommands(w);
    const e = w.entities.get(ship);
    expect(e?.kind).toBe('combatShip');
    expect((e as CombatShip).moveTarget).toEqual({ x: 50, y: 60 });
    expect(w.messageQueue.length).toBe(0);
  });

  it('LWW: ein out-of-order eintreffender niedrigerer Versions-Command wird verworfen', () => {
    // E1/DIS-84: Latenz aktiv → Commands kommen gestaffelt an. Jeder Command kommt
    // sendTick + MIN_LATENCY_TICKS an; nach dem Einplanen bis zur Ankunft vorrücken.
    const w = createWorld(9);
    const ship = addShip(w);
    const lat = COMMS_CONFIG.MIN_LATENCY_TICKS;

    // Höhere Version zuerst (sendTick 0 → Ankunft Tick `lat`).
    w.commands.push({
      type: 'move',
      player: 1,
      entity: ship,
      to: { x: 100, y: 0 },
      sendTick: w.tick,
      version: 2,
    });
    applyCommands(w); // tick 0: eingeplant
    w.tick = lat;
    applyCommands(w); // angekommen & angewandt
    expect((w.entities.get(ship) as CombatShip).moveTarget).toEqual({ x: 100, y: 0 });

    // Danach trifft eine ältere Version (1) ein → muss vom LWW-Guard verworfen werden.
    w.commands.push({
      type: 'move',
      player: 1,
      entity: ship,
      to: { x: -100, y: 0 },
      sendTick: w.tick,
      version: 1,
    });
    applyCommands(w);
    w.tick += lat;
    applyCommands(w);
    expect((w.entities.get(ship) as CombatShip).moveTarget).toEqual({ x: 100, y: 0 });

    // Eine NEUERE Version (3) wird wieder angewandt.
    w.commands.push({
      type: 'move',
      player: 1,
      entity: ship,
      to: { x: 7, y: 7 },
      sendTick: w.tick,
      version: 3,
    });
    applyCommands(w);
    w.tick += lat;
    applyCommands(w);
    expect((w.entities.get(ship) as CombatShip).moveTarget).toEqual({ x: 7, y: 7 });
  });
});
