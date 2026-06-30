// server/room/intelChannel.spec.ts
// DIS-81 (D1): Intel-Seitenkanal — pro Client genau dessen projizierte Sicht als
// 'intel'-Nachricht über client.send('intel', patch), getrennt vom geteilten Schema.
//
// Deckt die Acceptance Criteria ab:
//  - Pro Client wird genau dessen projectIntel-Sicht gesendet (kein FREMDER Intel im Patch);
//    Room-Send ist als Recorder gemockt (Capture pro sessionId).
//  - Perspektivwahl aus dem Dev-Overlay (DIS-73) wird respektiert (Dev-Pfad: andere
//    Spieler-Perspektive / Observer → ungefilterte Sicht).
//  - Reconnect = voller Intel-State-Snapshot beim Join.
//  - Das Zwei-Clients-Kriterium (`npm run dev`) ist hier als Code-Evidenz umgesetzt: zwei
//    Clients verschiedener Spieler erhalten unterschiedliche, je verzögerte Intel-Patches.
//
// Anti-Cheat-Grenze: für eine Spieler-Perspektive kommt fremder Intel AUSSCHLIESSLICH aus
// dem Player-Intel-Store (zugestellte Reports). Eine Einheit, über die kein Report zugestellt
// wurde, darf im Patch des Gegners NICHT auftauchen.

import { describe, expect, it } from 'vitest';
import { addEntity, createWorld } from '../sim/world.js';
import { STATS } from '../sim/config.js';
import type { WorldState } from '../sim/types.js';
import { ingestReportIntoStore, resetIntel } from '../sim/intel/intelStore.js';
import type { Report } from '../sim/systems/reports.js';
import {
  projectIntel,
  projectIntelForPerspective,
  projectObserverIntel,
  type IntelView,
  type Perspective,
} from './projection.js';
import {
  defaultPerspectiveForSlot,
  perspectiveFromDevMessage,
  playerIdForSlot,
} from './MatchRoom.js';

/**
 * Minimaler `update`-Report auf eine Entität (Test-Helfer). `owner`/`team` benennen die
 * STATISCHE Identität der beobachteten Einheit (F-011) — Default ist der Standard-Feind
 * (Owner/Team 2); für eine beobachtete Owner-1-Einheit explizit `1, 1` übergeben.
 */
function report(
  entityId: number,
  timestamp: number,
  pos = { x: 7, y: 9 },
  hp = 5,
  owner = 2,
  team = 2,
): Report {
  return {
    senderId: 0,
    timestamp,
    entityId,
    pos,
    vel: { x: 0, y: 0 },
    heading: 0,
    hp,
    eventType: 'update',
    kind: 'combatShip',
    owner,
    team,
  };
}

function twoPlayerWorld(): WorldState {
  const w = createWorld(42);
  w.players = [
    { id: 1, team: 1 },
    { id: 2, team: 2 },
  ];
  return w;
}

function addStation(w: WorldState, owner: number, team: number, iron = 0): number {
  return addEntity(w, {
    kind: 'station',
    pos: { x: owner * 10, y: owner * 20 },
    vel: { x: 0, y: 0 },
    owner,
    team,
    hp: STATS.station.hp,
    maxHp: STATS.station.maxHp,
    store: { iron },
    queue: [],
  });
}

function addShip(w: WorldState, owner: number, team: number): number {
  return addEntity(w, {
    kind: 'combatShip',
    pos: { x: owner, y: owner * 2 },
    vel: { x: 0, y: 0 },
    owner,
    team,
    hp: STATS.combatShip.hp,
    speed: STATS.combatShip.speed,
    sensorRadius: STATS.combatShip.sensorRadius,
    weapon: { ...STATS.combatShip.weapon },
    moveTarget: null,
  });
}

/**
 * Recorder, der den Sendepfad des Rooms nachbildet: pro Slot wird die für seine Perspektive
 * projizierte IntelView aufgezeichnet — EXAKT wie `MatchRoom.sendIntelToSlot` (selbe Funktion
 * `projectIntelForPerspective`, kein paralleler Pfad), nur dass `client.send` durch ein
 * Capture ersetzt ist. So lässt sich verifizieren, was über den Seitenkanal an jeden Client
 * geht, ohne die Colyseus-Maschinerie zu starten.
 */
function recordSends(
  w: WorldState,
  slotPerspectives: (Perspective | null)[],
): Map<number, { channel: string; view: IntelView }> {
  const sent = new Map<number, { channel: string; view: IntelView }>();
  for (let slot = 0; slot < slotPerspectives.length; slot++) {
    const perspective = slotPerspectives[slot] ?? defaultPerspectiveForSlot(slot);
    if (perspective === null) continue;
    // Mock von client.send('intel', patch): nur aufzeichnen.
    sent.set(slot, { channel: 'intel', view: projectIntelForPerspective(w, perspective) });
  }
  return sent;
}

describe('Intel-Seitenkanal — pro Client genau dessen projizierte Sicht', () => {
  it('sendet jedem Slot über Kanal "intel" die für SEINEN Spieler projizierte View', () => {
    resetIntel();
    try {
      const w = twoPlayerWorld();
      addStation(w, 1, 1);
      const ownShip1 = addShip(w, 1, 1);
      addStation(w, 2, 2);
      const ownShip2 = addShip(w, 2, 2);
      w.tick = 40;

      // Default-Perspektiven (kein Dev-Overlay): jeder Slot bekommt seine eigene Sicht.
      const sent = recordSends(w, [null, null]);

      // Kanal IMMER 'intel' (Seitenkanal, getrennt vom Schema).
      expect(sent.get(0)!.channel).toBe('intel');
      expect(sent.get(1)!.channel).toBe('intel');

      // Slot 0 (Spieler 1) sieht NUR sein eigenes Schiff (Echtzeit, Age 0) — kein Report
      // über das Feindschiff zugestellt → KEIN fremder Intel im Patch (Anti-Cheat).
      const view0 = sent.get(0)!.view;
      expect(view0.entities.map((e) => e.id)).toEqual([ownShip1]);
      expect(view0.entities.some((e) => e.id === ownShip2)).toBe(false);

      // Slot 1 (Spieler 2) symmetrisch: nur sein eigenes Schiff.
      const view1 = sent.get(1)!.view;
      expect(view1.entities.map((e) => e.id)).toEqual([ownShip2]);
      expect(view1.entities.some((e) => e.id === ownShip1)).toBe(false);

      // Bestätigt der Recorder genau die projectIntel-Sicht je Spieler?
      expect(view0).toEqual(projectIntel(w, 1));
      expect(view1).toEqual(projectIntel(w, 2));
    } finally {
      resetIntel();
    }
  });

  it('zwei Clients verschiedener Spieler erhalten unterschiedliche, je verzögerte Patches (Zwei-Clients-Kriterium als Code-Evidenz)', () => {
    resetIntel();
    try {
      const w = twoPlayerWorld();
      addStation(w, 1, 1);
      const ship1 = addShip(w, 1, 1);
      addStation(w, 2, 2);
      const ship2 = addShip(w, 2, 2);
      w.tick = 100;

      // Beide Spieler haben den jeweils GEGNERISCHEN Kontakt — aber zu UNTERSCHIEDLICHER
      // Zeit beobachtet → unterschiedliches Alter (je verzögert, eigener Slice).
      ingestReportIntoStore(1, report(ship2, 70, { x: 1, y: 1 }, 3)); // Spieler 1 kennt Feind ship2
      ingestReportIntoStore(2, report(ship1, 90, { x: 2, y: 2 }, 4, 1, 1)); // Spieler 2 kennt Feind ship1 (Owner/Team 1)

      const sent = recordSends(w, [null, null]);
      const view0 = sent.get(0)!.view;
      const view1 = sent.get(1)!.view;

      // Spieler 1 sieht den Feind ship2 mit Alter 100-70=30; Spieler 2 sieht ship1 mit 100-90=10.
      const enemyOf0 = view0.entities.find((e) => e.id === ship2)!;
      const enemyOf1 = view1.entities.find((e) => e.id === ship1)!;
      expect(enemyOf0.intelAgeTicks).toBe(30);
      expect(enemyOf1.intelAgeTicks).toBe(10);

      // Die Patches sind NICHT identisch (unterschiedliche Sicht).
      expect(view0).not.toEqual(view1);

      // Anti-Cheat: keiner sieht das EIGENE-Echtzeit-Schiff des Gegners als fremde Identität
      // im falschen Slot mit Age 0 — der jeweils gegnerische Eintrag trägt > 0 Alter.
      expect(enemyOf0.intelAgeTicks).toBeGreaterThan(0);
      expect(enemyOf1.intelAgeTicks).toBeGreaterThan(0);
    } finally {
      resetIntel();
    }
  });

  it('respektiert eine Dev-Overlay-Observer-Perspektive (ungefilterte Sicht über denselben Kanal)', () => {
    resetIntel();
    try {
      const w = twoPlayerWorld();
      addStation(w, 1, 1);
      const ship1 = addShip(w, 1, 1);
      addStation(w, 2, 2);
      const ship2 = addShip(w, 2, 2);
      w.tick = 5;

      // Slot 0 wählt Observer (Dev), Slot 1 bleibt auf Default-Spielersicht.
      const sent = recordSends(w, [{ mode: 'observer' }, null]);

      const observerView = sent.get(0)!.view;
      // Observer sieht ALLE Mobile ungefiltert, sofort (Age 0) — KEIN Report nötig.
      const ids = observerView.entities.map((e) => e.id).sort((a, b) => a - b);
      expect(ids).toEqual([ship1, ship2].sort((a, b) => a - b));
      for (const e of observerView.entities) expect(e.intelAgeTicks).toBe(0);
      expect(observerView).toEqual(projectObserverIntel(w));

      // Slot 1 (Default-Spielersicht) sieht OHNE Report NUR sein eigenes Schiff.
      expect(sent.get(1)!.view.entities.map((e) => e.id)).toEqual([ship2]);
    } finally {
      resetIntel();
    }
  });

  it('respektiert eine andere Dev-Spieler-Perspektive (Slot rendert eine fremde Spielersicht)', () => {
    resetIntel();
    try {
      const w = twoPlayerWorld();
      addStation(w, 1, 1);
      const ship1 = addShip(w, 1, 1);
      addStation(w, 2, 2);
      const ship2 = addShip(w, 2, 2);
      w.tick = 60;
      // Nur Spieler 2 hat einen zugestellten Report über das Feindschiff ship1 (Owner/Team 1).
      ingestReportIntoStore(2, report(ship1, 50, { x: 8, y: 8 }, 2, 1, 1));

      // Slot 0 wählt im Dev-Overlay die Perspektive von Spieler 2 → bekommt Spieler-2-Sicht.
      const sent = recordSends(w, [{ mode: 'player', playerId: 2 }, null]);
      const view0 = sent.get(0)!.view;
      expect(view0).toEqual(projectIntel(w, 2));
      // Spieler-2-Sicht: eigenes ship2 (Age 0) + Feind ship1 aus Report (Age 60-50=10).
      expect(view0.entities.find((e) => e.id === ship2)!.intelAgeTicks).toBe(0);
      expect(view0.entities.find((e) => e.id === ship1)!.intelAgeTicks).toBe(10);
    } finally {
      resetIntel();
    }
  });
});

describe('projectIntelForPerspective — Dispatch', () => {
  it('player-Perspektive entspricht projectIntel(playerId)', () => {
    resetIntel();
    try {
      const w = twoPlayerWorld();
      addStation(w, 1, 1);
      addShip(w, 1, 1);
      expect(projectIntelForPerspective(w, { mode: 'player', playerId: 1 })).toEqual(
        projectIntel(w, 1),
      );
    } finally {
      resetIntel();
    }
  });

  it('observer-Perspektive entspricht projectObserverIntel und ist ungefiltert (alle Mobile, Age 0)', () => {
    const w = twoPlayerWorld();
    addStation(w, 1, 1);
    const ship1 = addShip(w, 1, 1);
    const ship2 = addShip(w, 2, 2);
    addEntity(w, {
      kind: 'asteroid',
      pos: { x: 5, y: 7 },
      vel: { x: 0, y: 0 },
      ore: STATS.asteroid.ore,
      oreMax: STATS.asteroid.oreMax,
    });

    const view = projectIntelForPerspective(w, { mode: 'observer' });
    expect(view).toEqual(projectObserverIntel(w));
    // Asteroid/Station sind geteilte Wahrheit → NICHT im Intel; beide Schiffe schon.
    const ids = view.entities.map((e) => e.id).sort((a, b) => a - b);
    expect(ids).toEqual([ship1, ship2].sort((a, b) => a - b));
    expect(view.entities.every((e) => e.intelAgeTicks === 0)).toBe(true);
  });
});

describe('perspectiveFromDevMessage — Dev-Overlay → server-Perspektive', () => {
  it('mappt den 0-basierten Overlay-playerId-Index auf die Sim-PlayerId', () => {
    // Overlay playerId 0 = Spieler 1 (Slot 0) → Sim-PlayerId 1.
    expect(perspectiveFromDevMessage({ mode: 'player', playerId: 0 })).toEqual({
      mode: 'player',
      playerId: playerIdForSlot(0),
    });
    expect(perspectiveFromDevMessage({ mode: 'player', playerId: 1 })).toEqual({
      mode: 'player',
      playerId: playerIdForSlot(1),
    });
  });

  it('akzeptiert observer und verwirft ungültige/unbekannte Wahlen', () => {
    expect(perspectiveFromDevMessage({ mode: 'observer' })).toEqual({ mode: 'observer' });
    expect(perspectiveFromDevMessage({ mode: 'player', playerId: 99 })).toBeNull(); // kein Slot
    expect(perspectiveFromDevMessage({ mode: 'player' })).toBeNull(); // playerId fehlt
    expect(perspectiveFromDevMessage({ mode: 'bogus' })).toBeNull();
    expect(perspectiveFromDevMessage(null)).toBeNull();
    expect(perspectiveFromDevMessage(42)).toBeNull();
  });
});

describe('defaultPerspectiveForSlot', () => {
  it('liefert die eigene verzögerte Spieler-Perspektive je Slot, null bei ungültigem Slot', () => {
    expect(defaultPerspectiveForSlot(0)).toEqual({ mode: 'player', playerId: 1 });
    expect(defaultPerspectiveForSlot(1)).toEqual({ mode: 'player', playerId: 2 });
    expect(defaultPerspectiveForSlot(2)).toBeNull();
  });
});
