// client/render/palette.spec.ts
// Reiner Wert-Test (kein DOM) für die Render-Konstanten aus DIS-65:
// Layer-Reihenfolge (hinten→vorn), Welt-Palette + 8 Spielerfarben mit fixem P1/P2.

import { describe, expect, it } from 'vitest';
import { LAYER_ORDER, layerIndex, type LayerName } from './layers.js';
import {
  WORLD_PALETTE,
  PLAYER_COLORS,
  NEUTRAL_TINT,
  colorForOwner,
  AGE_APPEARANCE,
  appearanceForBucket,
  desaturateHex,
} from './palette.js';

describe('layers (DIS-A-46 §7)', () => {
  it('defines the named layers back→front in spec order', () => {
    const expected: LayerName[] = [
      'background',
      'sensorPulses',
      'asteroids',
      'miningLines',
      'thrustParticles',
      'unitBody',
      'unitHue',
      'combatFx',
      'hud',
    ];
    expect([...LAYER_ORDER]).toEqual(expected);
  });

  it('background is the backmost layer and hud the frontmost', () => {
    expect(LAYER_ORDER[0]).toBe('background');
    expect(LAYER_ORDER[LAYER_ORDER.length - 1]).toBe('hud');
    // back→front = ascending index.
    expect(layerIndex('asteroids')).toBeLessThan(layerIndex('unitBody'));
    expect(layerIndex('unitBody')).toBeLessThan(layerIndex('combatFx'));
  });
});

describe('world palette (DIS-A-46 §2)', () => {
  it('carries the deep-space background and the neutral asteroid grey', () => {
    expect(WORLD_PALETTE.backgroundDeepSpace).toBe('#0a0e14');
    expect(WORLD_PALETTE.asteroidGrey).toBe('#6c7787');
  });
});

describe('player colors (DIS-A-46 §3)', () => {
  it('has exactly 8 player colors', () => {
    expect(PLAYER_COLORS).toHaveLength(8);
  });

  it('fixes P1 blue and P2 red', () => {
    expect(PLAYER_COLORS[0]).toBe('#5b9cff');
    expect(PLAYER_COLORS[1]).toBe('#ff5247');
  });
});

describe('colorForOwner tint lookup', () => {
  it('returns the player hue for a valid owner slot', () => {
    expect(colorForOwner(0)).toBe('#5b9cff');
    expect(colorForOwner(1)).toBe('#ff5247');
    expect(colorForOwner(7)).toBe(PLAYER_COLORS[7]);
  });

  it('falls back to the neutral tint for null / out-of-range owners', () => {
    expect(colorForOwner(null)).toBe(NEUTRAL_TINT);
    expect(colorForOwner(-1)).toBe(NEUTRAL_TINT);
    expect(colorForOwner(8)).toBe(NEUTRAL_TINT);
    expect(NEUTRAL_TINT).toBe(WORLD_PALETTE.asteroidGrey);
  });
});

describe('age-bucket appearance (DIS-A-46 §6, D3 buckets — F1)', () => {
  it('fresh is full saturation/alpha and not a ghost', () => {
    const fresh = appearanceForBucket('fresh');
    expect(fresh.saturation).toBe(1);
    expect(fresh.baseAlpha).toBe(1);
    expect(fresh.ghost).toBe(false);
  });

  it('old is desaturated and dimmed but still a filled body', () => {
    const old = appearanceForBucket('old');
    expect(old.saturation).toBeLessThan(1);
    expect(old.baseAlpha).toBeLessThan(1);
    expect(old.ghost).toBe(false);
  });

  it('veryOld is a ghost outline, most desaturated and most dimmed', () => {
    const veryOld = appearanceForBucket('veryOld');
    expect(veryOld.ghost).toBe(true);
    expect(veryOld.saturation).toBeLessThan(appearanceForBucket('old').saturation);
    expect(veryOld.baseAlpha).toBeLessThan(appearanceForBucket('old').baseAlpha);
  });

  it('gives each bucket distinguishable saturation/outline/alpha (fresh != old != veryOld)', () => {
    const f = AGE_APPEARANCE.fresh;
    const o = AGE_APPEARANCE.old;
    const v = AGE_APPEARANCE.veryOld;
    // saturation strictly decreases fresh > old > veryOld
    expect(f.saturation).toBeGreaterThan(o.saturation);
    expect(o.saturation).toBeGreaterThan(v.saturation);
    // base alpha strictly decreases fresh > old > veryOld
    expect(f.baseAlpha).toBeGreaterThan(o.baseAlpha);
    expect(o.baseAlpha).toBeGreaterThan(v.baseAlpha);
    // only the very-old bucket switches to the ghost outline
    expect([f.ghost, o.ghost, v.ghost]).toEqual([false, false, true]);
  });

  it('falls back to fresh for an unknown bucket', () => {
    // @ts-expect-error — defensive runtime fallback for an out-of-contract value.
    expect(appearanceForBucket('bogus')).toBe(AGE_APPEARANCE.fresh);
  });
});

describe('desaturateHex (DIS-A-46 §6 Entsättigung Richtung neutral-grau)', () => {
  it('leaves the color unchanged at full saturation', () => {
    expect(desaturateHex('#5b9cff', 1)).toBe('#5b9cff');
  });

  it('collapses to the neutral grey at zero saturation', () => {
    expect(desaturateHex('#5b9cff', 0)).toBe(NEUTRAL_TINT);
  });

  it('produces an intermediate (distinct) color for partial saturation', () => {
    const mid = desaturateHex('#5b9cff', 0.45);
    expect(mid).not.toBe('#5b9cff');
    expect(mid).not.toBe(NEUTRAL_TINT);
  });

  it('clamps out-of-range saturation factors', () => {
    expect(desaturateHex('#5b9cff', 5)).toBe('#5b9cff');
    expect(desaturateHex('#5b9cff', -5)).toBe(NEUTRAL_TINT);
  });
});
