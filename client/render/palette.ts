// client/render/palette.ts
// Farb-Palette der Client-View (DIS-65, KB-Artikel DIS-A-46 §2/§3).
//
// Vertrags-Invariante (DIS-A-46 §0/§1): Farbe = Besitzer. Die Spielerfarbe wird als
// Tint-PARAMETER durchgereicht (`colorForOwner`), nicht je Primitiv hartkodiert. Asteroiden
// tragen NIE eine Spielerfarbe → neutrales Grau aus der Welt-Palette.
//
// Hex-Strings sind die autoritativen Werte aus DIS-A-46; P1 `#5b9cff` / P2 `#ff5247` sind fix.

/** Welt-Farben (`world colors`, nicht spielergebunden) — DIS-A-46 §2. */
export const WORLD_PALETTE = {
  /** Tiefraum-Hintergrund. */
  backgroundDeepSpace: '#0a0e14',
  /** Nebel / soft. */
  nebulaSoft: '#11161f',
  /** Struktur-Korpus / Panel. */
  structureBody: '#141b26',
  /** Lichtkante / ink. */
  inkEdge: '#e8edf4',
  /** Mid-Ton. */
  mid: '#aab4c2',
  /** Dim / neutral-graues Asteroiden-Grau. */
  asteroidGrey: '#6c7787',
  /** Gitter / rule. */
  gridRule: '#232c39',
  /** Sensor-/Komms-FX (entsättigtes Pale-Cyan-Weiß). */
  sensorFx: '#cfeaff',
  /** Kampf-FX-Blitz Start (Weiß). */
  combatFlashStart: '#fff3d6',
  /** Kampf-FX-Blitz Ende (Orange). */
  combatFlashEnd: '#ff8a3c',
  /** Ressourcen-Ader-Ton (Erz-Ocker/Amber, Material-Ton, kein Spieler-Hue). */
  resourceOcher: '#c98a3c',
} as const;

/**
 * Spielerfarben für bis zu 8 Spieler (DIS-A-46 §3), Slot-Reihenfolge P1..P8.
 * Index 0 = P1 (Blau), Index 1 = P2 (Rot). Konvention P1/P2 fix.
 */
export const PLAYER_COLORS: readonly string[] = [
  '#5b9cff', // P1 Blau
  '#ff5247', // P2 Rot
  '#38e0c0', // P3 Cyan/Teal
  '#ff9d3c', // P4 Amber-Orange
  '#b98cff', // P5 Violett
  '#8ee64a', // P6 Lime/Grün
  '#ff6fb5', // P7 Magenta
  '#ffd83c', // P8 Gelb
] as const;

/** Tint für eine neutrale (besitzerlose) Entität, z.B. Asteroid. */
export const NEUTRAL_TINT = WORLD_PALETTE.asteroidGrey;

/** Age-Bucket-Typ aus der View-Schicht (D3/DIS-83), hier nur fürs Darstellungs-Mapping gespiegelt. */
export type AgeBucketName = 'fresh' | 'old' | 'veryOld';

/**
 * Darstellungs-Rezept pro Age-Bucket (DIS-A-46 §6, D3-Buckets):
 * frisch = volle Sättigung, alt = entsättigt, sehr alt = Geist (nur Outline, kein Fill).
 *
 * - `saturation` [0..1]: wie weit die Besitzer-Spielerfarbe erhalten bleibt (1 = voll,
 *   0 = neutral-grau). Treibt die Entsättigung des Tints.
 * - `ghost`: `true` ⇒ Korpus wird NUR als Outline gezeichnet (kein gefüllter Body) = „Geist".
 * - `baseAlpha` [0..1]: Grund-Deckkraft des Buckets (vor dem Contact-Timeout-Fade).
 *
 * Werte sind bewusst je Bucket unterscheidbar (frisch != alt != sehr alt), damit ein Spieler
 * Alter sofort liest.
 */
export interface AgeAppearance {
  /** Erhalt der Besitzerfarbe [0..1]; 1 = voll, 0 = neutral-grau. */
  saturation: number;
  /** Geist-Variante: nur Outline statt gefülltem Korpus. */
  ghost: boolean;
  /** Grund-Deckkraft des Buckets (vor Fade). */
  baseAlpha: number;
}

/** Darstellungs-Werte je Age-Bucket — frisch voll, alt entsättigt, sehr alt Geist. */
export const AGE_APPEARANCE: Readonly<Record<AgeBucketName, AgeAppearance>> = {
  fresh: { saturation: 1, ghost: false, baseAlpha: 1 },
  old: { saturation: 0.45, ghost: false, baseAlpha: 0.6 },
  veryOld: { saturation: 0.2, ghost: true, baseAlpha: 0.35 },
} as const;

/** Darstellungs-Rezept für einen Age-Bucket nachschlagen (Default frisch). */
export function appearanceForBucket(bucket: AgeBucketName): AgeAppearance {
  return AGE_APPEARANCE[bucket] ?? AGE_APPEARANCE.fresh;
}

/** Hex-Kanal (`#rrggbb`) → drei 8-bit-Komponenten. Rein, testbar. */
function hexChannels(hex: string): [number, number, number] {
  const n = parseInt(hex.replace('#', ''), 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

/**
 * Entsättigt einen Hex-Farbwert Richtung neutral-grau (`NEUTRAL_TINT`) anhand eines
 * Sättigungs-Faktors [0..1] (1 = unverändert, 0 = voll neutral). Rein/testbar — treibt die
 * Bucket-Entsättigung („alt") ohne den Tint je Primitiv hartzukodieren (DIS-A-46 §0/§6).
 */
export function desaturateHex(hex: string, saturation: number): string {
  const s = Math.max(0, Math.min(1, saturation));
  const [r, g, b] = hexChannels(hex);
  const [nr, ng, nb] = hexChannels(NEUTRAL_TINT);
  const mix = (c: number, n: number): number => Math.round(n + (c - n) * s);
  const out = (mix(r, nr) << 16) | (mix(g, ng) << 8) | mix(b, nb);
  return `#${out.toString(16).padStart(6, '0')}`;
}

/**
 * Spielerfarbe als Tint-Parameter (DIS-A-46 §0 „Tint, nicht hartkodiert").
 *
 * @param owner 0-basierter Spieler-Slot (0 = P1) oder `null` für neutral.
 * @returns Hex-Farbstring; `NEUTRAL_TINT`, wenn `owner` null oder außerhalb [0..7] liegt.
 */
export function colorForOwner(owner: number | null): string {
  if (owner === null || owner < 0 || owner >= PLAYER_COLORS.length) {
    return NEUTRAL_TINT;
  }
  return PLAYER_COLORS[owner]!;
}
