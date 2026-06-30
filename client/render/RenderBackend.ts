// client/render/RenderBackend.ts
// Render-Abstraktion der Client-View-Schicht (DIS-65, KB-Artikel DIS-A-46 §0).
//
// Sim/State liefert nur abstrakte Entitäten (Klasse, Besitzer, Pose, Zustand, Intel-Alter);
// diese Schicht mappt sie auf eine austauschbare Visual-Repräsentation. Das Primitiv-Backend
// (Pixi, DIS-66/T14) ist EINE Implementierung dieses Interface; ein späteres Sprite-/Partikel-
// Backend ist eine zweite — ohne Eingriff in Sim oder Spiellogik.
//
// WICHTIG (CLAUDE.md / ADR-016): `client/` importiert NIE `server/sim`. `EntityKind`/`Vec2`
// sind hier clientseitig deklariert (eigene Typen), NICHT aus dem Sim-Kern importiert.
//
// Reflektierte Namen (nicht umbenennen): das Interface `RenderBackend` mit `sync`/`emitFx`/
// `destroy`, die `VisualEntity`-Felder und die `FxEvent`-Felder.

/** 2D-Punkt — clientseitiger Typ (kompatibel zur Colyseus-Schema-Pose x/y). */
export interface Vec2 {
  x: number;
  y: number;
}

/**
 * Einheitenklasse für die View-Schicht (Form = Klasse, DIS-A-46 §1/§4).
 * Clientseitig deklariert; spiegelt die Sim-Entity-`kind`-Werte, ohne den Sim-Kern zu importieren.
 */
export type EntityKind = 'station' | 'asteroid' | 'miningDrone' | 'combatShip';

/**
 * Age-Bucket einer Intel-Entität aus `intelAgeTicks` (DIS-A-41 §Altern): `'fresh'` (< 5 s),
 * `'old'` (5–30 s), `'veryOld'` (> 30 s). Treibt NUR die Darstellung (Verblassen/Unsicherheit),
 * nicht das Löschen. Geteilte (Echtzeit-)Wahrheit ist immer `'fresh'`.
 */
export type AgeBucket = 'fresh' | 'old' | 'veryOld';

/**
 * Abstrakte, render-fertige Sicht auf eine Entität. Farbe = Besitzer (`owner` als Tint),
 * Asteroiden tragen `owner = null` (neutral); `intelAgeTicks` koppelt an die Intel-/Delay-
 * Darstellung (DIS-A-46 §6).
 *
 * `ageBucket` + `fade` sind die View-Klassifikation aus D3 (DIS-83), die ein Backend (F1,
 * PrimitiveBackend) fürs Rendern lesen kann: `ageBucket` für Entsättigung/Geist-Effekte, `fade`
 * (1 = voll sichtbar … 0 = unsichtbar) für den Contact-Timeout-Fade mobiler Intel-Einheiten.
 * Reine Klassifikation — die konkreten Render-Effekte sind F1, nicht das View-Model.
 */
export interface VisualEntity {
  id: number;
  kind: EntityKind;
  owner: number | null;
  pos: Vec2;
  rot: number;
  intelAgeTicks: number;
  /** Age-Bucket aus `intelAgeTicks`; geteilte Echtzeit-Wahrheit ist immer `'fresh'`. */
  ageBucket: AgeBucket;
  /** Sichtbarkeits-Restanteil [0..1] des Contact-Timeout-Fades (1 für statische/geteilte). */
  fade: number;
}

/**
 * Effekt-Event der Signal-/Effekt-Sprache (DIS-A-46 §5). Als Event modelliert, damit ein
 * Sprite-/Partikel-Backend es reicher rendern kann, ohne dass die Sim-/Logik-Schicht sich ändert.
 * `to` ist nur für gerichtete Effekte (z.B. Mining-Linie Drohne↔Asteroid) gesetzt.
 */
export interface FxEvent {
  kind: 'mining' | 'comms' | 'combatHit' | 'thrust';
  at: Vec2;
  to?: Vec2;
}

/**
 * Austauschbares Render-Backend. Implementierungen (Primitiv/Sprite) halten dieselben
 * Vertrags-Invarianten (Form=Klasse, Farbe=Besitzer als Tint, benannte Layer, Intel-Alter).
 */
export interface RenderBackend {
  /** Gleicht die gezeichnete Szene auf die übergebene Entitätsliste ab. */
  sync(entities: VisualEntity[]): void;
  /** Stößt einen transienten Effekt an (Mining/Komms/Kampf/Triebwerk). */
  emitFx(fx: FxEvent): void;
  /** Räumt alle Ressourcen des Backends auf. */
  destroy(): void;
}
