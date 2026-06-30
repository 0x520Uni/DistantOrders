// server/sim/comms/network.ts
// Comms-Netz-Datenmodell (DIS-74 / KB DIS-A-36): Knotenklassen, typeFactor und
// edgeCost — die GRUNDLAGE für Routing (Dijkstra/Hops folgen in A2/A3).
//
// Hier steckt KEIN Routing (kein Dijkstra) — nur das gewichtete Datenmodell:
//  - Knoten-Ableitung aus dem WorldState (welche Entities sind Knoten, welche Klasse),
//  - typeFactor(u,v) (Backbone vs. Endpunkt → Latenzfaktor),
//  - edgeCost(u,v) = max(MIN_LATENCY_TICKS, ceil(distance·typeFactor·LATENCY_SCALE)).
//
// Routing rechnet über REALE aktuelle Positionen (nicht verzögerte Intel) —
// DIS-A-36 §Reale Positionen. Headless/deterministisch: kein Math.random, keine
// Pixi/Colyseus/DOM-Abhängigkeit (.claude/rules/typescript-sim.md).
//
// Reflektierte Namen / COMMS_CONFIG-Feldnamen sind Vertrag (A2/A3 lesen sie) —
// nicht umbenennen.

import { COMMS_CONFIG } from '../config.js';
import type { Entity, EntityId, Vec2, WorldState } from '../types.js';

/**
 * Zwei Knotenklassen (DIS-A-36):
 *  - `backbone` (Stationen, später Relay-Schiffe) dürfen FREMDEN Verkehr weiterleiten
 *    (Zwischen-Hop erlaubt).
 *  - `endpoint` (Einzelschiffe/Scouts/Verbandsführer) sind nur Quelle/Senke.
 * Mining-/Scout-Drohnen sind KEINE eigenen Knoten — sie klinken über ihre
 * Heimatstation ein (siehe `deriveNodes`).
 */
export type NodeClass = 'backbone' | 'endpoint';

/** Ein Kommunikationsknoten: eine Entity mit Klasse + realer aktueller Position. */
export interface CommsNode {
  id: EntityId;
  class: NodeClass;
  /** Reale aktuelle Position (Referenz auf die Entity-Position, nicht kopiert). */
  pos: Vec2;
}

/**
 * Klassifiziert eine Entity als Kommunikationsknoten — oder `null`, wenn sie
 * keinen EIGENEN Knoten bildet (Drohnen klinken über ihre Heimatstation ein;
 * Asteroiden sind keine Netzteilnehmer).
 *
 * - `station`        → `backbone` (leitet weiter; später auch Relay-Schiffe)
 * - `combatShip`     → `endpoint` (Einzelschiff/Verbandsführer: nur Quelle/Senke)
 * - `miningDrone`    → `null` (kein eigener Knoten — über Heimatstation)
 * - `scoutDrone`     → `null` (kein eigener Knoten — über Heimatstation, DIS-90)
 * - `asteroid`       → `null` (kein Netzteilnehmer)
 */
export function nodeClass(e: Entity): NodeClass | null {
  switch (e.kind) {
    case 'station':
      return 'backbone';
    case 'combatShip':
      return 'endpoint';
    case 'miningDrone':
    case 'scoutDrone':
    case 'asteroid':
      return null;
  }
}

/**
 * Leitet die Knotenmenge des Kommunikationsnetzes aus dem WorldState ab —
 * über die REALEN aktuellen Positionen (DIS-A-36 §Reale Positionen).
 *
 * Genau die Entities mit einer Klasse (`nodeClass != null`) werden Knoten:
 * Stationen (backbone) und Einzelschiffe (endpoint). Drohnen/Asteroiden nicht.
 * Iteration über die Map in stabiler Insertion-Order (Determinismus, ADR-015).
 */
export function deriveNodes(w: WorldState): CommsNode[] {
  const nodes: CommsNode[] = [];
  for (const e of w.entities.values()) {
    const cls = nodeClass(e);
    if (cls === null) continue;
    nodes.push({ id: e.id, class: cls, pos: e.pos });
  }
  return nodes;
}

/**
 * Ob `id` aktuell ein Kommunikationsknoten ist — aufgelöst über die REALEN
 * aktuellen Positionen/Entities des WorldState (DIS-A-36 §Reale Positionen).
 * Da `deriveNodes` pro Aufruf frisch aus `w.entities` ableitet, sind Spawn und
 * Destroy zwischen zwei Routing-Events automatisch berücksichtigt: ein zwischen
 * Hops zerstörter Knoten existiert hier nicht mehr (→ Verlust-Behandlung in
 * `messageQueueSystem`). Keine separate Topologie-Cache-/Snapshot-Schicht — die
 * Knotenmenge ist immer eine Ableitung des aktuellen Zustands.
 */
export function nodeExists(w: WorldState, id: EntityId): boolean {
  const e = w.entities.get(id);
  return e !== undefined && nodeClass(e) !== null;
}

/**
 * Latenzfaktor einer Kante zwischen zwei Knoten (DIS-A-36 §Kantenkosten):
 *  - Station↔Station  → `FACTOR_STATION_STATION` (1.0, schnellstes Backbone)
 *  - Relay beteiligt   → `FACTOR_RELAY` (1.3) — Platzhalter, bis Relay-Schiffe
 *    als eigene Knotenklasse existieren (ADR-006/007); aktuell nicht erreichbar,
 *    aber als Vertrag vorhanden.
 *  - sonst (Schiff/Endpunkt beteiligt) → `FACTOR_SHIP` (2.0)
 *
 * Reine Funktion über die Knotenklassen — symmetrisch in (u,v).
 */
export function typeFactor(u: CommsNode, v: CommsNode): number {
  if (isRelay(u) || isRelay(v)) {
    return COMMS_CONFIG.FACTOR_RELAY;
  }
  if (u.class === 'backbone' && v.class === 'backbone') {
    return COMMS_CONFIG.FACTOR_STATION_STATION;
  }
  return COMMS_CONFIG.FACTOR_SHIP;
}

/**
 * Kantenkosten in Ticks zwischen zwei Knoten (DIS-A-36):
 *
 *   edgeCost(u,v) = max(MIN_LATENCY_TICKS,
 *                       ceil(distance(u,v) · typeFactor(u,v) · LATENCY_SCALE))
 *
 * Ganzzahlige Tick-Kosten (`ceil`), keine Floats in der Ausgabe. `MIN_LATENCY_TICKS`
 * verhindert 0-Tick-Sofortkommunikation selbst zwischen Nachbarn. Symmetrisch in
 * (u,v). Der Graph ist konzeptionell vollständig — jedes Knotenpaar hat eine Kante
 * (keine harte Reichweitenblase, ADR-007).
 */
export function edgeCost(u: CommsNode, v: CommsNode): number {
  const dist = distance(u.pos, v.pos);
  const raw = Math.ceil(dist * typeFactor(u, v) * COMMS_CONFIG.LATENCY_SCALE);
  return Math.max(COMMS_CONFIG.MIN_LATENCY_TICKS, raw);
}

/** Euklidische Distanz zweier Positionen (reale Welt-Koordinaten). */
function distance(a: Vec2, b: Vec2): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/**
 * Ob ein Knoten ein Relay ist. Relay-Schiffe sind in Phase 2 noch keine eigene
 * Knotenklasse (ADR-006/007 geparkt) — daher aktuell immer `false`. Vorhanden,
 * damit `typeFactor` den Relay-Fall jetzt schon vertraglich abbildet.
 */
function isRelay(_node: CommsNode): boolean {
  return false;
}
