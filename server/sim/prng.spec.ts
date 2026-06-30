// server/sim/prng.spec.ts
import { describe, it, expect } from 'vitest';
import { createRng, nextRandom } from './prng.js';

describe('prng', () => {
  it('produces an identical sequence for the same seed', () => {
    const a = createRng(12345);
    const b = createRng(12345);
    const seqA = Array.from({ length: 20 }, () => nextRandom(a));
    const seqB = Array.from({ length: 20 }, () => nextRandom(b));
    expect(seqA).toEqual(seqB);
  });

  it('produces a different sequence for a different seed', () => {
    const a = createRng(1);
    const b = createRng(2);
    const seqA = Array.from({ length: 20 }, () => nextRandom(a));
    const seqB = Array.from({ length: 20 }, () => nextRandom(b));
    expect(seqA).not.toEqual(seqB);
  });

  it('returns values in [0, 1)', () => {
    const s = createRng(99);
    for (let i = 0; i < 1000; i++) {
      const v = nextRandom(s);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });

  it('advances the cursor on each draw', () => {
    const s = createRng(7);
    expect(s.cursor).toBe(0);
    nextRandom(s);
    expect(s.cursor).toBe(1);
    nextRandom(s);
    expect(s.cursor).toBe(2);
  });

  it('keeps RngState as plain data (no function)', () => {
    const s = createRng(42);
    nextRandom(s);
    expect(typeof s).toBe('object');
    for (const v of Object.values(s)) {
      expect(typeof v).not.toBe('function');
    }
    // strukturell genau {seed, cursor}
    expect(Object.keys(s).sort()).toEqual(['cursor', 'seed']);
    // serialisierbar ohne Verlust
    const round = JSON.parse(JSON.stringify(s));
    expect(round).toEqual(s);
  });

  it('is reproducible from a serialized (seed, cursor) state', () => {
    const s = createRng(555);
    for (let i = 0; i < 5; i++) nextRandom(s);
    const snapshot = JSON.parse(JSON.stringify(s));
    const next = nextRandom(s);
    // resume aus dem Snapshot ergibt denselben nächsten Wert
    const resumed = { seed: snapshot.seed, cursor: snapshot.cursor };
    expect(nextRandom(resumed)).toBe(next);
  });
});
