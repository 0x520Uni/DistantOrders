// client/ui/MapMarkers.spec.ts
// DIS-92 (I1): Map-Marker-/Ping-Basis-Stufe (KB DIS-A-44). Reiner Wert-Test (kein DOM/Pixi):
// jedes der drei relevanten Ereignisse (Feindkontakt / Stationsgefahr / Command-Fehler) erzeugt
// GENAU EINEN Marker der passenden Kategorie an der korrekten Welt-Position; Marker laufen ab.
//
// Die Event→Marker-Abbildung (markerFromEvent) und die Ablauf-Logik (pruneExpired) sind reine
// Funktionen; die Feindkontakt-/Stationsgefahr-Derivation lebt im MarkerEventTracker (intelView).
// `client/` importiert NIE `server/sim` — alle Strukturen sind clientseitig gespiegelt.

import { describe, expect, it } from 'vitest';
import {
  MARKER_TTL_MS,
  isExpired,
  markerFromEvent,
  pruneExpired,
  worldToScreen,
  type MarkerEvent,
} from './mapMarkers.js';
import {
  MarkerEventTracker,
  type IntelView,
  type MatchStateSnapshot,
  type SharedEntitySnapshot,
} from '../view/intelView.js';

function station(
  id: number,
  owner: number,
  hp: number,
  x = 100,
  y = -50,
): SharedEntitySnapshot {
  return { id, kind: 'station', x, y, owner, team: owner, hp, ironStore: 0, ore: 0 };
}

function sharedState(entities: SharedEntitySnapshot[]): MatchStateSnapshot {
  return { tick: 10, winner: -1, entities };
}

describe('markerFromEvent (Event→Marker, Basis-Stufe)', () => {
  it('Feindkontakt → genau ein enemy-contact-Marker an der Ereignisposition', () => {
    const event: MarkerEvent = { category: 'enemy-contact', pos: { x: -200, y: 75 }, entityId: 7 };
    const marker = markerFromEvent(event, 1, 1000);
    expect(marker.category).toBe('enemy-contact');
    expect(marker.pos).toEqual({ x: -200, y: 75 });
    expect(marker.id).toBe(1);
    expect(marker.entityId).toBe(7);
    expect(marker.ttlMs).toBe(MARKER_TTL_MS);
  });

  it('Stationsgefahr → genau ein station-danger-Marker an der Stationsposition', () => {
    const marker = markerFromEvent({ category: 'station-danger', pos: { x: 100, y: -50 } }, 2, 1000);
    expect(marker.category).toBe('station-danger');
    expect(marker.pos).toEqual({ x: 100, y: -50 });
  });

  it('Command-Fehler → genau ein command-error-Marker an der Ereignisposition', () => {
    const marker = markerFromEvent({ category: 'command-error', pos: { x: 0, y: 0 } }, 3, 1000);
    expect(marker.category).toBe('command-error');
    expect(marker.pos).toEqual({ x: 0, y: 0 });
  });
});

describe('Marker laufen ab (Auto-Expire, flache Liste, kein Gewicht)', () => {
  it('isExpired erst ab Ablauf der Lebensdauer', () => {
    const marker = markerFromEvent({ category: 'enemy-contact', pos: { x: 0, y: 0 } }, 1, 0, 1000);
    expect(isExpired(marker, 500)).toBe(false);
    expect(isExpired(marker, 1000)).toBe(true);
  });

  it('pruneExpired entfernt abgelaufene, behält frische', () => {
    const fresh = markerFromEvent({ category: 'enemy-contact', pos: { x: 0, y: 0 } }, 1, 900, 1000);
    const old = markerFromEvent({ category: 'command-error', pos: { x: 0, y: 0 } }, 2, 0, 1000);
    const pruned = pruneExpired([fresh, old], 1500);
    expect(pruned).toHaveLength(1);
    expect(pruned[0]!.id).toBe(1);
  });
});

describe('worldToScreen (deckungsgleich zu PixiStage.fitArena)', () => {
  it('Welt-Ursprung landet in der Canvas-Mitte', () => {
    expect(worldToScreen({ x: 0, y: 0 }, { width: 800, height: 800 }, 2000)).toEqual({
      x: 400,
      y: 400,
    });
  });

  it('skaliert mit der kleineren Canvas-Dimension', () => {
    // scale = min(800,600)/(2*2000) = 0.15; Mitte x = 800/2 = 400 → (2000,0) → x = 400 + 300 = 700
    expect(worldToScreen({ x: 2000, y: 0 }, { width: 800, height: 600 }, 2000)).toEqual({
      x: 700,
      y: 300,
    });
  });
});

describe('MarkerEventTracker — Derivation aus vorhandenen Client-Strömen', () => {
  it('neuer Feindkontakt → genau ein enemy-contact an der Intel-Position', () => {
    const tracker = new MarkerEventTracker();
    const view: IntelView = {
      entities: [{ id: 7, kind: 'combatShip', owner: 2, pos: { x: -200, y: 75 }, hp: 80, intelAgeTicks: 3 }],
    };
    const events = tracker.enemyContacts(view, /* localOwner */ 1);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ category: 'enemy-contact', pos: { x: -200, y: 75 }, entityId: 7 });
  });

  it('bekannter Kontakt im Folge-Snapshot erzeugt KEINEN neuen Marker', () => {
    const tracker = new MarkerEventTracker();
    const view: IntelView = {
      entities: [{ id: 7, kind: 'combatShip', owner: 2, pos: { x: 0, y: 0 }, hp: 80, intelAgeTicks: 0 }],
    };
    expect(tracker.enemyContacts(view, 1)).toHaveLength(1); // erstmals
    expect(tracker.enemyContacts(view, 1)).toHaveLength(0); // nun bekannt
  });

  it('eigene mobile Einheit (owner == localOwner) ist KEIN Feindkontakt', () => {
    const tracker = new MarkerEventTracker();
    const view: IntelView = {
      entities: [{ id: 9, kind: 'combatShip', owner: 1, pos: { x: 0, y: 0 }, hp: 100, intelAgeTicks: 0 }],
    };
    expect(tracker.enemyContacts(view, 1)).toHaveLength(0);
  });

  it('eigene Station mit sinkender hp → genau ein station-danger an der Stationsposition', () => {
    const tracker = new MarkerEventTracker();
    // Erster Snapshot etabliert die Basis-hp (kein Marker).
    expect(tracker.stationDanger(sharedState([station(1, 1, 1000)]), 1)).toHaveLength(0);
    // hp sinkt → Gefahr.
    const events = tracker.stationDanger(sharedState([station(1, 1, 950)]), 1);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ category: 'station-danger', pos: { x: 100, y: -50 }, entityId: 1 });
  });

  it('Station ohne hp-Verlust und fremde Station erzeugen keine Stationsgefahr', () => {
    const tracker = new MarkerEventTracker();
    tracker.stationDanger(sharedState([station(1, 1, 1000), station(2, 2, 1000)]), 1);
    // eigene unverändert, fremde sinkt → kein Marker (nur eigene Stationen zählen)
    const events = tracker.stationDanger(sharedState([station(1, 1, 1000), station(2, 2, 500)]), 1);
    expect(events).toHaveLength(0);
  });
});
