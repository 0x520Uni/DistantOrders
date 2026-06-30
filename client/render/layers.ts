// client/render/layers.ts
// Benannte Render-Layer (DIS-65, KB-Artikel DIS-A-46 §7) — hinten → vorn.
//
// Layer werden BENANNT gehalten, nicht über Ad-hoc-Z-Werte: beide Backends (Primitiv & späteres
// Asset/Partikel-Backend) hängen sich an dieselben Layer. Die Reihenfolge im Array `LAYER_ORDER`
// ist die Zeichenreihenfolge (Index 0 = hinten, letzter Index = vorn).

/** Eine benannte Render-Schicht. Reihenfolge stammt aus `LAYER_ORDER`. */
export type LayerName =
  | 'background'
  | 'sensorPulses'
  | 'asteroids'
  | 'miningLines'
  | 'thrustParticles'
  | 'unitBody'
  | 'unitHue'
  | 'combatFx'
  | 'hud';

/**
 * Render-Layer in Zeichenreihenfolge hinten → vorn (DIS-A-46 §7):
 * 1 Hintergrund → 2 Sensor-/Komms-Pulse → 3 Asteroiden → 4 Mining-/Routen-Linien →
 * 5 Triebwerks-Partikel → 6 Unit-Korpus → 7 Unit-Lichtpunkte/Fraktions-Hue →
 * 8 Kampf-FX → 9 HUD/UI.
 */
export const LAYER_ORDER: readonly LayerName[] = [
  'background',
  'sensorPulses',
  'asteroids',
  'miningLines',
  'thrustParticles',
  'unitBody',
  'unitHue',
  'combatFx',
  'hud',
] as const;

/** Z-Index eines Layers (= Position in `LAYER_ORDER`, hinten=0). */
export function layerIndex(name: LayerName): number {
  return LAYER_ORDER.indexOf(name);
}
