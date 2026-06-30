// server/sim/victory.spec.ts
// DIS-63: Siegcheck (Pipeline-Schritt 8) + deterministische Match-Reset-Seed-Folge.
//
// Deckt die Acceptance Criteria ab:
//  - winner wird genau dann gesetzt, wenn nur noch EIN Team eine Station hat;
//  - zwei Stationen DESSELBEN Teams (anderer Spieler) ⇒ winner bleibt null, bis
//    alle Stationen aller anderen Teams weg sind;
//  - solange ≥2 Teams Stationen haben, bleibt winner == null;
//  - die Reset-Seed-Folge ist reproduzierbar (deterministisch über mehrere Resets).

import { describe, expect, it } from 'vitest';
import { victorySystem } from './systems/victory.js';
import { addEntity, byKind, createWorld, removeEntity } from './world.js';
import { STATS } from './config.js';
import type { Station, WorldState } from './types.js';
import {
  createSeedSequence,
  nextSeed,
  resetWorldInPlace,
  seedForMatch,
} from '../room/matchReset.js';

/** Welt mit gegebener Spieler-/Team-Aufstellung (ohne Map). */
function worldWithPlayers(players: { id: number; team: number }[]): WorldState {
  const w = createWorld(42);
  w.players = players.map((p) => ({ id: p.id, team: p.team }));
  return w;
}

/** Fügt eine Station für owner/team an die Welt; gibt die EntityId zurück. */
function addStation(w: WorldState, owner: number, team: number): number {
  return addEntity(w, {
    kind: 'station',
    pos: { x: 0, y: 0 },
    vel: { x: 0, y: 0 },
    owner,
    team,
    hp: STATS.station.hp,
    maxHp: STATS.station.maxHp,
    store: { iron: 0 },
    queue: [],
  });
}

describe('victorySystem (Pipeline-Schritt 8)', () => {
  it('setzt winner auf das letzte Team, sobald nur EIN Team noch eine Station hat', () => {
    const w = worldWithPlayers([
      { id: 1, team: 1 },
      { id: 2, team: 2 },
    ]);
    const s1 = addStation(w, 1, 1);
    addStation(w, 2, 2);

    // Beide Teams haben Stationen → kein Sieger.
    victorySystem(w);
    expect(w.winner).toBeNull();

    // Team 1 verliert seine Station → Team 2 gewinnt.
    removeEntity(w, s1);
    victorySystem(w);
    expect(w.winner).toBe(2);
  });

  it('bleibt null, solange ≥2 Teams Stationen haben', () => {
    const w = worldWithPlayers([
      { id: 1, team: 1 },
      { id: 2, team: 2 },
      { id: 3, team: 3 },
    ]);
    addStation(w, 1, 1);
    addStation(w, 2, 2);
    addStation(w, 3, 3);

    victorySystem(w);
    expect(w.winner).toBeNull();

    // Ein Team raus, immer noch 2 Teams → weiter offen.
    const stationsTeam1 = byKind<Station>(w, 'station').filter((s) => s.team === 1);
    for (const s of stationsTeam1) removeEntity(w, s.id);
    victorySystem(w);
    expect(w.winner).toBeNull();
  });

  it('zwei Stationen DESSELBEN Teams ⇒ winner bleibt null, bis alle anderen Teams weg sind', () => {
    const w = worldWithPlayers([
      { id: 1, team: 1 },
      { id: 2, team: 1 }, // anderer Spieler, gleiches Team
      { id: 3, team: 2 },
    ]);
    const s1 = addStation(w, 1, 1);
    const s2 = addStation(w, 2, 1); // zweite Station von Team 1 (Spieler 2)
    const enemy = addStation(w, 3, 2);

    // Gegner lebt → kein Sieg.
    victorySystem(w);
    expect(w.winner).toBeNull();

    // Eine der beiden Team-1-Stationen fällt — Gegner lebt noch → weiter offen.
    removeEntity(w, s1);
    victorySystem(w);
    expect(w.winner).toBeNull();
    expect(s2).toBeGreaterThan(0); // s2 existiert weiterhin

    // Gegner (Team 2) fällt → erst JETZT gewinnt Team 1.
    removeEntity(w, enemy);
    victorySystem(w);
    expect(w.winner).toBe(1);
  });

  it('kein Sieg bei nur einem bekannten Team (Solo/Sandbox, kein Konkurrent)', () => {
    const w = worldWithPlayers([{ id: 1, team: 1 }]);
    addStation(w, 1, 1);
    victorySystem(w);
    expect(w.winner).toBeNull();
  });

  it('überschreibt einen bereits gesetzten winner nicht', () => {
    const w = worldWithPlayers([
      { id: 1, team: 1 },
      { id: 2, team: 2 },
    ]);
    addStation(w, 1, 1);
    w.winner = 5; // künstlich vorbelegt
    victorySystem(w);
    expect(w.winner).toBe(5);
  });
});

describe('deterministische Reset-Seed-Folge', () => {
  it('seed = baseSeed + matchIndex, ohne Date.now/Math.random', () => {
    const seq = createSeedSequence(1000);
    expect(seedForMatch(seq, 0)).toBe(1000);
    expect(seedForMatch(seq, 1)).toBe(1001);
    expect(seedForMatch(seq, 3)).toBe(1003);
  });

  it('nextSeed liefert eine reproduzierbare Folge über mehrere Resets', () => {
    const a = createSeedSequence(7);
    const b = createSeedSequence(7);
    const seqA = [nextSeed(a), nextSeed(a), nextSeed(a), nextSeed(a)];
    const seqB = [nextSeed(b), nextSeed(b), nextSeed(b), nextSeed(b)];
    expect(seqA).toEqual([7, 8, 9, 10]);
    expect(seqA).toEqual(seqB); // gleicher Start ⇒ gleiche Folge
  });

  it('resetWorldInPlace leert Entities, reseedet und behält die Spieler-Slots', () => {
    const seq = createSeedSequence(100);
    const w = createWorld(nextSeed(seq)); // seed 100
    w.players = [
      { id: 1, team: 1 },
      { id: 2, team: 2 },
    ];
    // Match „läuft": ein paar Entities + Fortschritt.
    addStation(w, 1, 1);
    w.tick = 500;
    w.winner = 1;
    w.msgSeq = 9;

    const seed = nextSeed(seq); // seed 101
    resetWorldInPlace(w, seed);

    // Reseedet + zurückgesetzt.
    expect(w.seed).toBe(101);
    expect(w.rng.seed).toBe(101);
    expect(w.rng.cursor).toBeGreaterThanOrEqual(0);
    expect(w.tick).toBe(0);
    expect(w.winner).toBeNull();
    expect(w.msgSeq).toBe(0);
    // Spieler-Slots erhalten.
    expect(w.players).toEqual([
      { id: 1, team: 1 },
      { id: 2, team: 2 },
    ]);
    // generateMap lief → frische Map mit Stationen (2 Spawns).
    expect(byKind(w, 'station').length).toBe(2);
  });

  it('gleicher Reset-Seed erzeugt eine identische frische Map (Determinismus)', () => {
    const w1 = createWorld(1);
    const w2 = createWorld(999);
    w1.players = [{ id: 1, team: 1 }, { id: 2, team: 2 }];
    w2.players = [{ id: 1, team: 1 }, { id: 2, team: 2 }];

    resetWorldInPlace(w1, 555);
    resetWorldInPlace(w2, 555);

    const e1 = byKind(w1, 'station').map((s) => ({ x: s.pos.x, y: s.pos.y, team: (s as Station).team }));
    const e2 = byKind(w2, 'station').map((s) => ({ x: s.pos.x, y: s.pos.y, team: (s as Station).team }));
    expect(e1).toEqual(e2);
    expect(w1.entities.size).toBe(w2.entities.size);
  });
});
