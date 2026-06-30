// server/room/observer.spec.ts
// DIS-93 (J1, KB DIS-A-* Plan Cluster J): Observer-Rolle — eine Room-Rolle, die den
// Real-time-State ALLER Spieler OHNE Intel-Filterung und OHNE Delay sieht (Spektator/Dev,
// zugänglich über das Dev-Overlay DIS-73). Technisch billig auf dem per-Player-Intel-Kanal (D1):
// derselbe `'intel'`-Sendepfad, nur mit ungefiltertem, real-time Inhalt (`projectObserverIntel`).
//
// Deckt die Acceptance Criteria ab:
//  - Ein Observer-Client erhält ALLE Einheiten BEIDER Spieler real-time (intelAgeTicks == 0).
//  - Ein normaler Spieler erhält weiterhin NUR seine gefilterte, verzögerte Sicht — eine
//    Feindeinheit, über die KEIN Report zugestellt wurde, fehlt bei ihm (Anti-Cheat-Grenze),
//    während sie beim Observer present + fresh (Age 0) ist; eine Feindeinheit MIT zugestelltem
//    Report ist beim Spieler nur VERZÖGERT (Age > 0), beim Observer ebenfalls real-time (Age 0).
//
// Die Anti-Cheat-Grenze normaler Spieler bleibt UNANGETASTET — NUR die Observer-Rolle umgeht
// den Filter. Beweis: dieselbe Welt, derselbe Sendepfad (`projectIntelForPerspective` über den
// Recorder, exakt wie `MatchRoom.sendIntelToSlot`), aber die Spieler-Perspektive liefert weiter
// `projectIntel` (Store-basiert, verzögert), nur die Observer-Perspektive liefert die
// ungefilterte `projectObserverIntel`-Sicht.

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
import { defaultPerspectiveForSlot } from './MatchRoom.js';

/** Minimaler `update`-Report auf eine Entität (Test-Helfer, deckungsgleich zu intelChannel.spec). */
function report(entityId: number, timestamp: number, pos = { x: 7, y: 9 }, hp = 5): Report {
  return {
    senderId: 0,
    timestamp,
    entityId,
    pos,
    vel: { x: 0, y: 0 },
    heading: 0,
    hp,
    eventType: 'update',
    // Statische Identität (F-011): die hier gemeldeten Feinde sind Schiffe (Owner/Team 2).
    kind: 'combatShip',
    owner: 2,
    team: 2,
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
 * Recorder, der den Room-Sendepfad nachbildet (exakt wie `MatchRoom.sendIntelToSlot`): pro
 * Slot wird die für seine Perspektive projizierte IntelView aufgezeichnet — selbe Funktion
 * `projectIntelForPerspective`, kein paralleler Pfad, nur `client.send` durch ein Capture
 * ersetzt. So lässt sich verifizieren, was über den Seitenkanal an Observer- vs. Spieler-
 * Clients geht, ohne die Colyseus-Maschinerie zu starten.
 */
function recordSends(
  w: WorldState,
  slotPerspectives: (Perspective | null)[],
): Map<number, { channel: string; view: IntelView }> {
  const sent = new Map<number, { channel: string; view: IntelView }>();
  for (let slot = 0; slot < slotPerspectives.length; slot++) {
    const perspective = slotPerspectives[slot] ?? defaultPerspectiveForSlot(slot);
    if (perspective === null) continue;
    sent.set(slot, { channel: 'intel', view: projectIntelForPerspective(w, perspective) });
  }
  return sent;
}

describe('Observer-Rolle — ungefilterte Real-time-Projektion (J1)', () => {
  it('Observer-Client sieht ALLE Einheiten BEIDER Spieler real-time (intelAgeTicks == 0)', () => {
    resetIntel();
    try {
      const w = twoPlayerWorld();
      addStation(w, 1, 1);
      const ship1 = addShip(w, 1, 1);
      addStation(w, 2, 2);
      const ship2 = addShip(w, 2, 2);
      // Mehr Mobile beider Spieler, um „ALLE Einheiten" zu prüfen (nicht nur je eines).
      const drone1 = addEntity(w, {
        kind: 'miningDrone',
        pos: { x: 30, y: 40 },
        vel: { x: 0, y: 0 },
        owner: 1,
        team: 1,
        hp: STATS.miningDrone.hp,
        speed: STATS.miningDrone.speed,
        sensorRadius: STATS.miningDrone.sensorRadius,
        cargo: 0,
        cargoCap: STATS.miningDrone.cargoCap,
        miningRate: STATS.miningDrone.miningRate,
        homeStation: 0,
        mineState: 'idle',
        targetField: null,
      });
      w.tick = 250;

      // KEIN Report zugestellt — der Observer braucht trotzdem keinen (ungefiltert).
      const view = projectObserverIntel(w);
      const ids = view.entities.map((e) => e.id).sort((a, b) => a - b);
      // Alle MOBILEN Einheiten beider Spieler sind enthalten (Stationen sind geteilte Wahrheit
      // und laufen übers Schema, NICHT über den Intel-Kanal — exakt wie projectIntel).
      expect(ids).toEqual([ship1, ship2, drone1].sort((a, b) => a - b));
      // Jede Einheit ist Real-time: Age 0.
      for (const e of view.entities) expect(e.intelAgeTicks).toBe(0);
      // Beide Owner sind vertreten (kein per-Player-Filter).
      const owners = new Set(view.entities.map((e) => e.owner));
      expect(owners.has(1)).toBe(true);
      expect(owners.has(2)).toBe(true);
    } finally {
      resetIntel();
    }
  });

  it('normaler Spieler sieht nur seine gefilterte, verzögerte Sicht — Observer dieselbe Einheit real-time', () => {
    resetIntel();
    try {
      const w = twoPlayerWorld();
      addStation(w, 1, 1);
      const ship1 = addShip(w, 1, 1);
      addStation(w, 2, 2);
      const ship2 = addShip(w, 2, 2);
      w.tick = 100;

      // Spieler 1 hat einen ZUGESTELLTEN, ALTEN Report über den Feind ship2 (Age 100-60=40);
      // über das Feindschiff hat Spieler 1 KEINEN weiteren Kontakt. Spieler 2 hat KEINEN
      // Report über ship1 → ship1 darf bei Spieler 2 NICHT auftauchen (Anti-Cheat).
      ingestReportIntoStore(1, report(ship2, 60, { x: 1, y: 1 }, 3));

      const playerView1 = projectIntel(w, 1);
      const playerView2 = projectIntel(w, 2);
      const observerView = projectObserverIntel(w);

      // --- Anti-Cheat: Spieler 2 sieht den Feind ship1 NICHT (kein zugestellter Report) ---
      expect(playerView2.entities.some((e) => e.id === ship1)).toBe(false);
      // ... der Observer hingegen schon, und zwar real-time (Age 0).
      const obsShip1 = observerView.entities.find((e) => e.id === ship1)!;
      expect(obsShip1).toBeDefined();
      expect(obsShip1.intelAgeTicks).toBe(0);

      // --- Verzögerung: Spieler 1 sieht den Feind ship2 nur VERZÖGERT (Age == 40) ---
      const playerShip2 = playerView1.entities.find((e) => e.id === ship2)!;
      expect(playerShip2).toBeDefined();
      expect(playerShip2.intelAgeTicks).toBe(40);
      // ... der Observer sieht dieselbe Einheit real-time (Age 0) — kein Delay.
      const obsShip2 = observerView.entities.find((e) => e.id === ship2)!;
      expect(obsShip2).toBeDefined();
      expect(obsShip2.intelAgeTicks).toBe(0);

      // Observer sieht BEIDE Feindschiffe, jeder Spieler nur sein eigenes + ggf. gemeldete Feinde:
      // Spieler 2 hat NUR sein eigenes ship2 (Echtzeit), KEINEN Feind.
      expect(playerView2.entities.map((e) => e.id)).toEqual([ship2]);
    } finally {
      resetIntel();
    }
  });

  it('über den Room-Sendepfad: Observer-Slot bekommt die ungefilterte Sicht, Spieler-Slot seine gefilterte/verzögerte', () => {
    resetIntel();
    try {
      const w = twoPlayerWorld();
      addStation(w, 1, 1);
      const ship1 = addShip(w, 1, 1);
      addStation(w, 2, 2);
      const ship2 = addShip(w, 2, 2);
      w.tick = 30;

      // Slot 0 = Observer-Rolle (Dev-Overlay-Wahl), Slot 1 = normaler Spieler (Default-Sicht).
      const sent = recordSends(w, [{ mode: 'observer' }, null]);

      // Beide laufen über denselben Kanal 'intel' (D1-Sendepfad), nur der Inhalt unterscheidet sich.
      expect(sent.get(0)!.channel).toBe('intel');
      expect(sent.get(1)!.channel).toBe('intel');

      // Observer-Slot: ALLE Mobile beider Spieler, real-time (Age 0) — kein Report nötig.
      const observerView = sent.get(0)!.view;
      expect(observerView).toEqual(projectObserverIntel(w));
      const obsIds = observerView.entities.map((e) => e.id).sort((a, b) => a - b);
      expect(obsIds).toEqual([ship1, ship2].sort((a, b) => a - b));
      for (const e of observerView.entities) expect(e.intelAgeTicks).toBe(0);

      // Spieler-Slot (Slot 1 = Spieler 2): seine eigene, gefilterte Sicht — OHNE Report nur das
      // eigene ship2, KEIN Feind ship1 (Anti-Cheat unverändert).
      const playerView = sent.get(1)!.view;
      expect(playerView).toEqual(projectIntel(w, 2));
      expect(playerView.entities.map((e) => e.id)).toEqual([ship2]);
      expect(playerView.entities.some((e) => e.id === ship1)).toBe(false);
    } finally {
      resetIntel();
    }
  });
});
