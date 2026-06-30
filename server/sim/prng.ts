// server/sim/prng.ts
// Seeded PRNG als DATEN (kein Closure). Der Zufallszustand lebt als RngState
// { seed, cursor } im WorldState und ist damit serialisierbar / replay-fähig
// (ADR-015 D). Zufall wird ausschließlich über nextRandom(s) gezogen, was den
// cursor advanciert. KEIN Math.random().

import type { RngState } from './types.js';

/** Erzeugt einen frischen Zufallszustand aus einem Seed (cursor startet bei 0). */
export function createRng(seed: number): RngState {
  // seed deterministisch auf einen 32-bit-Unsigned-Bereich normalisieren.
  return { seed: seed >>> 0, cursor: 0 };
}

/**
 * Liefert die nächste Zufallszahl in [0, 1) und advanciert s.cursor um 1.
 * Reine Funktion von (seed, cursor): identischer (seed, cursor) → identisches
 * Ergebnis. Mischfunktion: mulberry32 über (seed + cursor).
 */
export function nextRandom(s: RngState): number {
  s.cursor = (s.cursor + 1) >>> 0;
  // mulberry32, geseedet mit (seed ^ cursor)-Kombination.
  let t = (s.seed + s.cursor * 0x6d2b79f5) >>> 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
