// server/room/matchReset.ts
// Deterministische Match-Reset-Helfer (DIS-63, F3 / Entscheidung 3, ADR-015 D).
//
// Der `MatchRoom` startet nach einem Sieg in place neu (kein Room-Dispose, gleiche
// Clients). Damit Matches reproduzierbar/replay-fähig bleiben, MUSS die Seed-Folge
// deterministisch sein — KEIN `Date.now()`/`Math.random()` als Seed. Stattdessen
// hält der Room einen `baseSeed` + `matchIndex` und zieht den Seed als reine
// Funktion `seed = baseSeed + matchIndex`.
//
// Dieses Modul ist bewusst isoliert (rein, ohne Colyseus/Pixi/DOM), damit die
// Seed-Folge und der World-Reset unit-testbar sind, ohne den `MatchRoom` zu
// instanziieren — und ohne die Sim an den Room zu koppeln.

import { generateMap } from '../sim/mapgen.js';
import { createRng } from '../sim/prng.js';
import { resetCommandIntake } from '../sim/commands.js';
import { resetIntel } from '../sim/intel/intelStore.js';
import { resetReports } from '../sim/systems/reports.js';
import type { WorldState } from '../sim/types.js';

/** Fortlaufender, deterministischer Match-Zähler eines Rooms. */
export interface MatchSeedSequence {
  /** Basis-Seed des Rooms (fix für die Lebensdauer des Rooms). */
  baseSeed: number;
  /** Index des aktuellen Matches (0 = erstes Match). Steigt bei jedem Reset. */
  matchIndex: number;
}

/** Frische Seed-Folge aus einem Basis-Seed (matchIndex startet bei 0). */
export function createSeedSequence(baseSeed: number): MatchSeedSequence {
  return { baseSeed: baseSeed >>> 0, matchIndex: 0 };
}

/**
 * Reiner Seed für einen gegebenen matchIndex: `seed = baseSeed + matchIndex`,
 * normalisiert auf 32-bit-Unsigned (wie `createRng`). Deterministisch — gleicher
 * (baseSeed, matchIndex) ⇒ gleicher Seed.
 */
export function seedForMatch(seq: MatchSeedSequence, matchIndex: number): number {
  return (seq.baseSeed + matchIndex) >>> 0;
}

/**
 * Zieht den NÄCHSTEN deterministischen Seed der Folge und advanciert `matchIndex`.
 * Beim ersten Aufruf liefert er `seedForMatch(seq, 0)`, danach 1, 2, … — also eine
 * reproduzierbare Folge über beliebig viele Resets. Kein `Math.random`/`Date.now`.
 */
export function nextSeed(seq: MatchSeedSequence): number {
  const seed = seedForMatch(seq, seq.matchIndex);
  seq.matchIndex = (seq.matchIndex + 1) >>> 0;
  return seed;
}

/**
 * Setzt einen bestehenden WorldState IN PLACE auf ein frisches Match mit dem
 * gegebenen Seed zurück: leert `entities`, setzt `seed`/`rng` aus `createRng`,
 * `tick`/`nextId`/`winner` zurück, leert `commands`/`messageQueue`, ruft
 * `generateMap`. **Belegte Spieler-Slots (`w.players`) bleiben erhalten** — die
 * gleichen Clients spielen weiter. Reine Daten-Operation (kein Room-Dispose).
 *
 * Hinweis: `generateMap` zieht ausschließlich aus `w.rng`, daher ergibt der
 * gleiche Seed dieselben Entities/IDs (Determinismus-Leitplanke).
 */
export function resetWorldInPlace(w: WorldState, seed: number): void {
  w.seed = seed;
  w.rng = createRng(seed);
  w.entities.clear();
  w.nextId = 1;
  w.tick = 0;
  w.winner = null;
  w.commands = [];
  w.messageQueue = [];
  w.msgSeq = 0;
  // Stationswechsel-Zustand (G1/DIS-87) mit zurücksetzen — frisches Match hat
  // keine aktive-Station-Wahl und keinen laufenden Wechsel/Lock.
  w.stationSwitch.clear();
  // players bleiben unangetastet — Slots/Teams bleiben über den Reset bestehen.
  generateMap(w);
}

/**
 * Setzt den MODUL-internen Sim-Zustand zurück, der NICHT Teil des serialisierten
 * `WorldState` ist, beim In-place-Match-Reset aber dennoch frisch sein MUSS:
 *  - der Command-LWW-Guard (`lastAppliedVersion`, commands.ts),
 *  - der per-Spieler Player-Intel-Store (intelStore.ts),
 *  - das hp-Tracking für die `hit`-Erkennung (`lastSeenHp`, reports.ts).
 *
 * Zentralisiert (F-012), damit ein neues modul-internes Singleton nicht erneut beim
 * Reset vergessen werden kann (zuvor blieb `lastSeenHp` über Matches hängen → stale
 * per-Beobachter-hp im Folgematch). Der `MatchRoom` ruft ausschließlich diesen Helfer.
 * Rein, ohne Colyseus/Pixi/DOM.
 */
export function resetMatchModuleState(): void {
  resetCommandIntake();
  resetIntel();
  resetReports();
}
