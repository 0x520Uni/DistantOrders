// client/command.spec.ts
// Reiner Wert-/Payload-Test (kein DOM) der Client-Command-Serialisierung (DIS-68).
//
// Prüft, dass move-/build-Commands in EXAKT der Vertragsform der Sim-`Command`-Union
// (server/sim/commands.ts) serialisiert werden:
//   move  → { type:'move',  player, entity,  to:{x,y}, sendTick, version }
//   build → { type:'build', player, station, unit,     sendTick, version }
// und dass die Netz-Schicht (sendMoveCommand/sendBuildCommand) genau diese Payload über
// room.send('command', …) verschickt. Headless (Node-Vitest) — kein Colyseus-/Pixi-/DOM-Code.

import { describe, it, expect, beforeEach } from 'vitest';
import {
  buildMoveCommand,
  buildBuildCommand,
  deriveLocalOwner,
  buildMatchStateMirror,
  type ClientCommand,
} from './net/commands.js';
import { matchStore, sendMoveCommand, sendBuildCommand } from './net/colyseusClient.js';
import type { MatchStateSnapshot, IntelView } from './view/intelView.js';

/** Minimaler Room-Stub: fängt room.send('command', payload) ab. */
function fakeRoom(): { send: (type: string, payload: unknown) => void; sent: { type: string; payload: unknown }[] } {
  const sent: { type: string; payload: unknown }[] = [];
  return {
    sent,
    send(type: string, payload: unknown) {
      sent.push({ type, payload });
    },
  };
}

describe('Client command serialization (DIS-68)', () => {
  it('buildMoveCommand produces the exact move payload form', () => {
    const cmd = buildMoveCommand({ player: 1, entity: 42, to: { x: 10, y: -5 }, sendTick: 7, version: 3 });
    expect(cmd).toEqual({
      type: 'move',
      player: 1,
      entity: 42,
      to: { x: 10, y: -5 },
      sendTick: 7,
      version: 3,
    });
    // Genau diese Keys, keine zusätzlichen.
    expect(Object.keys(cmd).sort()).toEqual(['entity', 'player', 'sendTick', 'to', 'type', 'version']);
  });

  it('buildBuildCommand produces the exact build payload form', () => {
    const cmd = buildBuildCommand({ player: 2, station: 9, unit: 'combatShip', sendTick: 12, version: 1 });
    expect(cmd).toEqual({
      type: 'build',
      player: 2,
      station: 9,
      unit: 'combatShip',
      sendTick: 12,
      version: 1,
    });
    expect(Object.keys(cmd).sort()).toEqual(['player', 'sendTick', 'station', 'type', 'unit', 'version']);
  });
});

// --- Lokale Identität aus den zwei Netz-Strömen (DIS-64-Naht) -----------------

const SHARED: MatchStateSnapshot = {
  tick: 5,
  winner: -1,
  entities: [
    // eigene Station (owner 1) — NICHT im Intel-Strom
    { id: 1, kind: 'station', x: 0, y: 0, owner: 1, team: 1, hp: 1000, ironStore: 250, ore: 0 },
    // fremde Station (owner 2) — taucht im Intel-Strom auf
    { id: 2, kind: 'station', x: 500, y: 0, owner: 2, team: 2, hp: 1000, ironStore: 0, ore: 0 },
    // neutraler Asteroid
    { id: 3, kind: 'asteroid', x: 100, y: 100, owner: -1, team: 0, hp: 0, ironStore: 0, ore: 500 },
    // eigenes Schiff (owner 1) — selektierbar
    { id: 4, kind: 'combatShip', x: 30, y: 0, owner: 1, team: 1, hp: 120, ironStore: 0, ore: 0 },
  ],
};

const INTEL: IntelView = {
  entities: [
    { id: 2, kind: 'station', owner: 2, pos: { x: 500, y: 0 }, hp: 1000, intelAgeTicks: 0 },
    { id: 5, kind: 'combatShip', owner: 2, pos: { x: 480, y: 10 }, hp: 120, intelAgeTicks: 0 },
  ],
};

describe('deriveLocalOwner (DIS-68)', () => {
  it('picks the shared station NOT reported as foreign in intel', () => {
    expect(deriveLocalOwner(SHARED, INTEL)).toBe(1);
  });

  it('returns null until shared state arrives', () => {
    expect(deriveLocalOwner(null, INTEL)).toBeNull();
  });
});

describe('buildMatchStateMirror (DIS-68 __matchState shape)', () => {
  it('mirrors tick, entityCountsByKind, store and winner', () => {
    const m = buildMatchStateMirror(SHARED, INTEL);
    expect(m.tick).toBe(5);
    expect(m.winner).toBeNull();
    // shared: station x2, asteroid x1, combatShip x1; intel adds only id 5 (combatShip).
    expect(m.entityCountsByKind).toEqual({ station: 2, asteroid: 1, combatShip: 2 });
    expect(m.store).toEqual({ 1: 250, 2: 0 });
  });
});

// --- Netz-Schicht sendet exakt diese Payloads über room.send -----------------

describe('sendMoveCommand / sendBuildCommand transmit the exact Command payload (DIS-68)', () => {
  beforeEach(() => {
    // Store mit identifizierbarer lokaler Identität (owner 1, station 1) seeden.
    matchStore.applyShared(SHARED);
    matchStore.applyIntel(INTEL);
  });

  it('sends a move command in exact contract form for the own ship', () => {
    const room = fakeRoom();
    const sent = sendMoveCommand(room as never, 4, { x: 120, y: 80 });
    expect(sent).not.toBeNull();
    expect(room.sent).toHaveLength(1);
    const entry = room.sent[0]!;
    expect(entry.type).toBe('command');
    const payload = entry.payload as ClientCommand;
    expect(payload.type).toBe('move');
    if (payload.type !== 'move') throw new Error('expected move');
    expect(payload.player).toBe(1);
    expect(payload.entity).toBe(4);
    expect(payload.to).toEqual({ x: 120, y: 80 });
    expect(payload.sendTick).toBe(5);
    expect(typeof payload.version).toBe('number');
    expect(Object.keys(payload).sort()).toEqual(['entity', 'player', 'sendTick', 'to', 'type', 'version']);
  });

  it('sends a build command in exact contract form to the own station', () => {
    const room = fakeRoom();
    const sent = sendBuildCommand(room as never, 'miningDrone');
    expect(sent).not.toBeNull();
    expect(room.sent).toHaveLength(1);
    const payload = room.sent[0]!.payload as ClientCommand;
    expect(payload.type).toBe('build');
    if (payload.type !== 'build') throw new Error('expected build');
    expect(payload.player).toBe(1);
    expect(payload.station).toBe(1);
    expect(payload.unit).toBe('miningDrone');
    expect(payload.sendTick).toBe(5);
    expect(typeof payload.version).toBe('number');
    expect(Object.keys(payload).sort()).toEqual(['player', 'sendTick', 'station', 'type', 'unit', 'version']);
  });

  it('increments version per target on repeated sends (LWW client-side)', () => {
    const room = fakeRoom();
    const a = sendMoveCommand(room as never, 4, { x: 1, y: 1 });
    const b = sendMoveCommand(room as never, 4, { x: 2, y: 2 });
    if (a?.type !== 'move' || b?.type !== 'move') throw new Error('expected moves');
    expect(b.version).toBeGreaterThan(a.version);
  });
});
