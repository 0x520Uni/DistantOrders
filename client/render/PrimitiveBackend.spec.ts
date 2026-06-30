// client/render/PrimitiveBackend.spec.ts
// Reiner Wert-/Logik-Test (KEIN DOM/Pixi) für die aus dem Primitiv-Backend extrahierten
// reinen Mapping-Helfer (DIS-66): Form=Klasse, Layer-Zuordnung, Tint-Konvertierung,
// Asteroid-Polygon-Determinismus. Das eigentliche Pixi-Rendering
// (DOM/WebGL) ist nicht headless testbar und wird als Manual-Run abgenommen (DIS-A-46 §8).

import { describe, expect, it } from 'vitest';
import {
  shapeForKind,
  bodyLayerForKind,
  fxLayerForKind,
  hexToNumber,
  asteroidPolygon,
} from './PrimitiveBackend.js';
import { colorForOwner, PLAYER_COLORS, NEUTRAL_TINT } from './palette.js';

describe('shapeForKind (DIS-A-46 §1/§4 Form=Klasse)', () => {
  it('maps each class to its primitive shape', () => {
    expect(shapeForKind('station').shape).toBe('circle');
    expect(shapeForKind('combatShip').shape).toBe('triangle');
    expect(shapeForKind('miningDrone').shape).toBe('dot');
    expect(shapeForKind('asteroid').shape).toBe('polygon');
  });

  it('encodes scale tier via radius (station largest, drone smallest)', () => {
    expect(shapeForKind('station').radius).toBeGreaterThan(shapeForKind('combatShip').radius);
    expect(shapeForKind('combatShip').radius).toBeGreaterThan(shapeForKind('miningDrone').radius);
  });
});

describe('layer assignment (DIS-A-46 §7 benannte Layer)', () => {
  it('puts asteroids on the asteroids layer and units on unitBody', () => {
    expect(bodyLayerForKind('asteroid')).toBe('asteroids');
    expect(bodyLayerForKind('station')).toBe('unitBody');
    expect(bodyLayerForKind('combatShip')).toBe('unitBody');
    expect(bodyLayerForKind('miningDrone')).toBe('unitBody');
  });

  it('routes each fx kind to its named layer', () => {
    expect(fxLayerForKind('mining')).toBe('miningLines');
    expect(fxLayerForKind('comms')).toBe('sensorPulses');
    expect(fxLayerForKind('thrust')).toBe('thrustParticles');
    expect(fxLayerForKind('combatHit')).toBe('combatFx');
  });
});

describe('tint = owner (DIS-A-46 §0/§3, via palette.colorForOwner)', () => {
  it('converts a player hue hex into the Pixi numeric tint', () => {
    expect(hexToNumber(colorForOwner(0))).toBe(parseInt(PLAYER_COLORS[0]!.slice(1), 16));
    expect(hexToNumber(colorForOwner(1))).toBe(parseInt(PLAYER_COLORS[1]!.slice(1), 16));
  });

  it('uses the neutral grey for asteroids (owner null)', () => {
    expect(hexToNumber(colorForOwner(null))).toBe(parseInt(NEUTRAL_TINT.slice(1), 16));
  });

  it('hexToNumber parses #rrggbb with and without hash', () => {
    expect(hexToNumber('#ffffff')).toBe(0xffffff);
    expect(hexToNumber('000000')).toBe(0x000000);
    expect(hexToNumber('#5b9cff')).toBe(0x5b9cff);
  });
});

describe('asteroidPolygon (DIS-A-46 §4 unregelmäßig, deterministisch)', () => {
  it('produces 2*sides coordinates', () => {
    expect(asteroidPolygon(1, 10, 7)).toHaveLength(14);
  });

  it('is deterministic for the same id (no per-frame jitter)', () => {
    expect(asteroidPolygon(42, 10)).toEqual(asteroidPolygon(42, 10));
  });

  it('differs by id (irregular per-asteroid silhouette)', () => {
    expect(asteroidPolygon(1, 10)).not.toEqual(asteroidPolygon(2, 10));
  });
});
