// client/ui/mapMarkers.ts
// Reine, framework-/DOM-freie Logik des Map-Marker-/Ping-Systems (I1/DIS-92, KB DIS-A-44
// Basis-Stufe). MapMarkers.vue konsumiert sie; die Ja/Welcher-Marker-Entscheidung lebt hier
// testbar (kein echtes DOM-Layout, kein Pixi), analog zu ackSignal.ts.
//
// Basis-Stufe (DIS-A-44): aus relevanten Ereignissen entsteht je EIN kurzlebiger Marker an der
// Ereignisposition, kategorie-gefärbt. KEIN Log-Panel, KEINE Gewichts-/Attention-Ökonomie
// (kommt später) — eine flache Liste kurzlebiger Pings, die nach kurzer Zeit auto-expiren.
//
// WICHTIG (CLAUDE.md / ADR-016): `client/` importiert NIE `server/sim`. Die Ereignis-Eingänge
// leiten sich aus bereits vorhandenen Client-Datenquellen ab (Intel-Strom D1 über intelView,
// Ack/Nack E2 über den 'ack'-Seitenkanal) — KEINE neue Server-Logik, reine HUD-Schicht.

import type { Vec2 } from '../render/RenderBackend.js';

/**
 * Marker-Kategorien der Basis-Stufe (DIS-A-44). Genau die drei vom Ticket geforderten:
 * - `enemy-contact`  — ein NEUER Feindkontakt taucht im Intel-Strom auf.
 * - `station-danger` — eine EIGENE Station gerät unter Beschuss (hp sinkt / `hit`).
 * - `command-error`  — ein Befehl wurde abgelehnt/verloren (Nack aus E2).
 */
export type MarkerCategory = 'enemy-contact' | 'station-danger' | 'command-error';

/**
 * Ein Marker-Ereignis: was passiert ist (Kategorie) und WO (Welt-Position). Bewusst entkoppelt
 * von der Quelle — sowohl die Intel-Derivation (intelView) als auch der Ack-Kanal (App.vue)
 * speisen dieselbe Form ein. Optionale `entityId` nur zur Dedup/Diagnose, nicht render-relevant.
 */
export interface MarkerEvent {
  category: MarkerCategory;
  /** Welt-Koordinate des Ereignisses (gleiche Welt-Einheiten wie die Stage). */
  pos: Vec2;
  /** Beteiligte Entity (Feind-/Stations-/Ziel-Id), falls bekannt — optional. */
  entityId?: number;
}

/**
 * Ein aktiver, kurzlebiger Map-Marker/Ping. `id` ist clientseitig fortlaufend (Render-Key);
 * `createdMs`/`ttlMs` treiben das Auto-Expire (flache Liste, kein Gewicht/Attention-Budget).
 */
export interface MapMarker {
  id: number;
  category: MarkerCategory;
  pos: Vec2;
  /** Wand-Uhr-Zeitpunkt der Erzeugung (ms). */
  createdMs: number;
  /** Lebensdauer in ms; danach gilt der Marker als abgelaufen. */
  ttlMs: number;
  /** Beteiligte Entity-Id (Diagnose), falls bekannt. */
  entityId?: number;
}

/** Default-Lebensdauer eines Pings in ms (kurz, unaufdringlich — Basis-Stufe). */
export const MARKER_TTL_MS = 3000;

/** CSS-Farbe je Kategorie (Tint des Pings) — bewusst zentral, MapMarkers.vue liest sie. */
export const MARKER_COLORS: Record<MarkerCategory, string> = {
  'enemy-contact': '#ff5247', // Feind-Rot (deckungsgleich zur P2-Spielerfarbe-Anmutung)
  'station-danger': '#ffb020', // Gefahr-Amber
  'command-error': '#c0c8d6', // dezentes Grau (Befehls-Fehler, zurückhaltend wie AckToast)
};

/**
 * Reine Abbildung Ereignis → Marker (der Kern-Wert-Test, AC2). Erzeugt GENAU EINEN Marker der
 * passenden Kategorie an der Ereignisposition. `id`/`createdMs` werden injiziert, damit die
 * Funktion deterministisch und ohne Wand-Uhr testbar bleibt.
 *
 * @param event    das Marker-Ereignis (Kategorie + Welt-Position).
 * @param id       fortlaufende clientseitige Marker-Id (Render-Key).
 * @param nowMs    Erzeugungszeitpunkt (ms) — Anker des Auto-Expire.
 * @param ttlMs    Lebensdauer (ms); Default `MARKER_TTL_MS`.
 */
export function markerFromEvent(
  event: MarkerEvent,
  id: number,
  nowMs: number,
  ttlMs: number = MARKER_TTL_MS,
): MapMarker {
  return {
    id,
    category: event.category,
    pos: { x: event.pos.x, y: event.pos.y },
    createdMs: nowMs,
    ttlMs,
    entityId: event.entityId,
  };
}

/** Ob ein Marker zum Zeitpunkt `nowMs` abgelaufen ist (Lebensdauer überschritten). */
export function isExpired(marker: MapMarker, nowMs: number): boolean {
  return nowMs - marker.createdMs >= marker.ttlMs;
}

/**
 * Entfernt abgelaufene Marker aus der flachen Liste (reiner Reducer, keine Mutation des Eingangs).
 * Basis-Stufe: kein Priorisieren/Gewichten — nur Lebensdauer-Filter.
 */
export function pruneExpired(markers: readonly MapMarker[], nowMs: number): MapMarker[] {
  return markers.filter((m) => !isExpired(m, nowMs));
}

/**
 * Welt→Screen-Abbildung der kreisrunden Arena (deckungsgleich zu PixiStage.fitArena, DIS-67):
 * `scale = min(w,h) / (2·arenaRadius)`, Welt-Ursprung (Arena-Mitte) in die Canvas-Mitte. So
 * teilen Stage und Marker-Overlay dieselbe Abbildung — der Ping sitzt exakt über dem Pixi-Punkt.
 * Reine Funktion (kein DOM) → testbar; das Overlay liefert nur die aktuelle Canvas-Größe.
 */
export function worldToScreen(
  world: Vec2,
  canvas: { width: number; height: number },
  arenaRadius: number,
): Vec2 {
  const scale = Math.min(canvas.width, canvas.height) / (2 * arenaRadius);
  return {
    x: canvas.width / 2 + world.x * scale,
    y: canvas.height / 2 + world.y * scale,
  };
}
