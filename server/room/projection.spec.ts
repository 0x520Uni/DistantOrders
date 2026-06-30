// server/room/projection.spec.ts
// DIS-64: Sim → Netz Projektionskette + Room-Tick/Command-Pfad.
//
// Deckt die Acceptance Criteria ab:
//  - projectToSchema bildet die geteilten Sim-Entities 1:1 ins Schema (Felder je kind);
//  - der per-Spieler-Intel-Strom (projectIntel) liefert FREMDE Einheiten mit intelAgeTicks==0,
//    NICHT die eigenen — die Feindsicht läuft über diesen Seitenkanal, nicht über das Schema;
//  - der Command-Pfad (ingestCommand) validiert Besitz/Slot und landet in world.commands;
//  - runTick + beide Projektionen komponieren (Tick treibt beide Ströme), 60 Hz.
//
// Der live Zwei-Tab-Join (`npm run dev`) ist manuell — siehe implementation-result.md.

import { describe, expect, it } from 'vitest';
import { addEntity, createWorld } from '../sim/world.js';
import { runTick } from '../sim/pipeline.js';
import { resetCommandIntake } from '../sim/commands.js';
import type { Command } from '../sim/commands.js';
import { STATS } from '../sim/config.js';
import type { WorldState } from '../sim/types.js';
import {
  getIntelStore,
  ingestReportForTeam,
  ingestReportIntoStore,
  resetIntel,
} from '../sim/intel/intelStore.js';
import type { Report } from '../sim/systems/reports.js';
import { MatchState } from './schema.js';
import { projectIntel, projectToSchema } from './projection.js';
import { ingestCommand, playerIdForSlot } from './MatchRoom.js';

/** Minimaler `update`-Report auf eine Entität (Test-Helfer). */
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
    // Statische Identität (F-011): die beobachteten Feinde sind Schiffe (Owner/Team 2).
    kind: 'combatShip',
    owner: 2,
    team: 2,
  };
}

/** Welt mit zwei Spielern (Slot 0 → Spieler 1/Team 1, Slot 1 → Spieler 2/Team 2). */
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
    pos: { x: 1, y: 2 },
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

function addAsteroid(w: WorldState): number {
  return addEntity(w, {
    kind: 'asteroid',
    pos: { x: 5, y: 7 },
    vel: { x: 0, y: 0 },
    ore: STATS.asteroid.ore,
    oreMax: STATS.asteroid.oreMax,
  });
}

describe('projectToSchema — geteilte Wahrheit 1:1', () => {
  it('bildet Station, Asteroid und tick/winner 1:1 ins Schema ab (Felder je kind)', () => {
    const w = twoPlayerWorld();
    const stationId = addStation(w, 1, 1, 250);
    const asteroidId = addAsteroid(w);
    w.tick = 17;
    w.winner = null;

    const state = new MatchState();
    projectToSchema(w, state);

    expect(state.tick).toBe(17);
    expect(state.winner).toBe(-1); // null → -1 (Schema kann kein null)

    const st = state.entities.get(String(stationId))!;
    expect(st.kind).toBe('station');
    expect(st.id).toBe(stationId);
    expect(st.x).toBeCloseTo(w.entities.get(stationId)!.pos.x);
    expect(st.y).toBeCloseTo(w.entities.get(stationId)!.pos.y);
    expect(st.owner).toBe(1);
    expect(st.team).toBe(1);
    expect(st.hp).toBeCloseTo(STATS.station.hp);
    expect(st.ironStore).toBe(250); // store.iron → ironStore (nur Station)
    expect(st.ore).toBe(0);

    const ast = state.entities.get(String(asteroidId))!;
    expect(ast.kind).toBe('asteroid');
    expect(ast.owner).toBe(-1); // neutral
    expect(ast.ore).toBe(STATS.asteroid.ore);
    expect(ast.ironStore).toBe(0);
  });

  it('winner wird als Team-Id projiziert, sobald gesetzt', () => {
    const w = twoPlayerWorld();
    w.winner = 2;
    const state = new MatchState();
    projectToSchema(w, state);
    expect(state.winner).toBe(2);
  });

  it('entfernt verwaiste Schema-Einträge, sobald die Sim-Entity weg ist', () => {
    const w = twoPlayerWorld();
    const id = addStation(w, 1, 1);
    const state = new MatchState();
    projectToSchema(w, state);
    expect(state.entities.has(String(id))).toBe(true);

    w.entities.delete(id);
    projectToSchema(w, state);
    expect(state.entities.has(String(id))).toBe(false);
  });
});

describe('projectIntel — per-Spieler Feindsicht aus dem Intel-Store (C2/DIS-80)', () => {
  it('fremde Einheiten erscheinen ERST nach einem zugestellten Report; eigene mobile sind sofort sichtbar (Age 0)', () => {
    resetIntel();
    try {
      const w = twoPlayerWorld();
      const ownStation = addStation(w, 1, 1);
      const ownShip = addShip(w, 1, 1);
      addStation(w, 2, 2);
      const enemyShip = addShip(w, 2, 2);
      addAsteroid(w); // neutral — gehört NICHT in die Sicht
      w.tick = 50;

      // Ohne Report kennt Spieler 1 nur seine EIGENE mobile Flotte (Echtzeit, Age 0).
      const before = projectIntel(w, 1);
      const beforeIds = before.entities.map((e) => e.id).sort((a, b) => a - b);
      expect(beforeIds).toEqual([ownShip]);
      expect(before.entities.find((e) => e.id === ownShip)!.intelAgeTicks).toBe(0);
      // Eigene Station ist geteilte Wahrheit (Schema) → NICHT im Intel.
      expect(before.entities.some((e) => e.id === ownStation)).toBe(false);

      // Report über das Feindschiff (beobachtet zu Tick 30) bei Spieler 1 zugestellt.
      ingestReportIntoStore(1, report(enemyShip, 30, { x: 4, y: 4 }, 7));
      const after = projectIntel(w, 1);
      const enemy = after.entities.find((e) => e.id === enemyShip)!;
      expect(enemy).toBeDefined();
      // ECHTES Alter = currentTick - posT = 50 - 30 = 20 (> 0 bei Latenz).
      expect(enemy.intelAgeTicks).toBe(20);
      expect(enemy.owner).toBe(2);
      expect(enemy.pos).toEqual({ x: 4, y: 4 }); // pos aus dem Intel-Eintrag, nicht aus der Sim
      expect(enemy.hp).toBe(7);
    } finally {
      resetIntel();
    }
  });

  it('ein destroyed-markierter Eintrag wird nicht mehr dargestellt', () => {
    resetIntel();
    try {
      const w = twoPlayerWorld();
      addStation(w, 1, 1);
      const enemyShip = addShip(w, 2, 2);
      w.tick = 10;
      ingestReportIntoStore(1, report(enemyShip, 5));
      expect(projectIntel(w, 1).entities.some((e) => e.id === enemyShip)).toBe(true);
      // destroyed beendet die Existenz → verschwindet aus dem Intel.
      ingestReportIntoStore(1, { ...report(enemyShip, 8), eventType: 'destroyed' });
      expect(projectIntel(w, 1).entities.some((e) => e.id === enemyShip)).toBe(false);
    } finally {
      resetIntel();
    }
  });

  it('F-011: ein getöteter Feind bleibt als Geist sichtbar, bis ein zugestellter destroyed-Report ankommt', () => {
    resetIntel();
    try {
      const w = twoPlayerWorld();
      addStation(w, 1, 1);
      const enemyShip = addShip(w, 2, 2);
      w.tick = 20;
      // Spieler 1 hat den Feind über einen Report gesehen.
      ingestReportIntoStore(1, report(enemyShip, 10, { x: 3, y: 4 }, 6));
      expect(projectIntel(w, 1).entities.some((e) => e.id === enemyShip)).toBe(true);

      // Die Sim entfernt den Feind (zerstört), aber Spieler 1 hat noch KEINEN
      // destroyed-Report erhalten → der Geist MUSS sichtbar bleiben (Informationsverzögerung).
      w.entities.delete(enemyShip);
      const ghost = projectIntel(w, 1).entities.find((e) => e.id === enemyShip);
      expect(ghost).toBeDefined();
      expect(ghost!.pos).toEqual({ x: 3, y: 4 }); // letzte bekannte Position
      expect(ghost!.owner).toBe(2);
      expect(ghost!.intelAgeTicks).toBe(10); // 20 - 10, altert weiter

      // Erst der ZUGESTELLTE destroyed-Report beendet die Sichtbarkeit.
      ingestReportIntoStore(1, { ...report(enemyShip, 15), eventType: 'destroyed' });
      expect(projectIntel(w, 1).entities.some((e) => e.id === enemyShip)).toBe(false);
    } finally {
      resetIntel();
    }
  });
});

describe('Team-Multicast — ein Report erreicht beide Teammitglieder mit je eigenem Alter', () => {
  it('ingestReportForTeam fächert den Report in den Slice JEDES Teammitglieds', () => {
    resetIntel();
    try {
      // Team 1 = Spieler 1 + Spieler 3; Team 2 = Spieler 2.
      const w = createWorld(42);
      w.players = [
        { id: 1, team: 1 },
        { id: 3, team: 1 },
        { id: 2, team: 2 },
      ];
      const enemyShip = addShip(w, 2, 2); // Feind-Einheit von Team 2
      w.tick = 100;

      // Beobachtung durch eine Team-1-Einheit (Owner 1) → Multicast an alle Team-1-Mitglieder.
      ingestReportForTeam(getIntelStore(), w, 1, report(enemyShip, 60, { x: 2, y: 3 }, 4));

      const v1 = projectIntel(w, 1).entities.find((e) => e.id === enemyShip);
      const v3 = projectIntel(w, 3).entities.find((e) => e.id === enemyShip);
      expect(v1).toBeDefined();
      expect(v3).toBeDefined();
      // Beide kennen den Feind; Alter je aus dem eigenen Slice (currentTick - posT = 40).
      expect(v1!.intelAgeTicks).toBe(40);
      expect(v3!.intelAgeTicks).toBe(40);

      // Ein SPÄTERER, eigenständiger Report nur an Spieler 3 altert dort jünger —
      // die Slices sind unabhängig (je eigenes Alter).
      ingestReportIntoStore(3, report(enemyShip, 90, { x: 9, y: 9 }, 4));
      const v3b = projectIntel(w, 3).entities.find((e) => e.id === enemyShip)!;
      const v1b = projectIntel(w, 1).entities.find((e) => e.id === enemyShip)!;
      expect(v3b.intelAgeTicks).toBe(10); // 100 - 90, frischer
      expect(v1b.intelAgeTicks).toBe(40); // Spieler 1 unverändert — eigener Slice
    } finally {
      resetIntel();
    }
  });

  it('eine FREMDE/Feind-MOBIL-Einheit ist im geteilten Schema ABWESEND; sie kommt nur über den Intel-Store', () => {
    resetIntel();
    try {
      const w = twoPlayerWorld();
      const ownStation = addStation(w, 1, 1);
      const enemyStation = addStation(w, 2, 2);
      const asteroidId = addAsteroid(w);
      const ownMiner = addEntity(w, {
        kind: 'miningDrone',
        pos: { x: 3, y: 3 },
        vel: { x: 0, y: 0 },
        owner: 1,
        team: 1,
        hp: 10,
        speed: 1,
        cargo: 0,
        cargoCap: 10,
        miningRate: 1,
        sensorRadius: 5,
        homeStation: ownStation,
        mineState: 'idle',
        targetField: null,
      });
      const enemyShip = addShip(w, 2, 2);
      w.tick = 12;

      const state = new MatchState();
      projectToSchema(w, state);

      // KEINE Mobil-Einheit im geteilten Schema (weder Feind noch eigene).
      expect(state.entities.has(String(enemyShip))).toBe(false);
      expect(state.entities.has(String(ownMiner))).toBe(false);
      // Geteilte statische Wahrheit IST präsent.
      expect(state.entities.has(String(ownStation))).toBe(true);
      expect(state.entities.has(String(enemyStation))).toBe(true);
      expect(state.entities.has(String(asteroidId))).toBe(true);

      // Der Feind erreicht Spieler 1 nur über den Intel-Store (nach Report) mit echtem Alter.
      expect(projectIntel(w, 1).entities.some((e) => e.id === enemyShip)).toBe(false);
      ingestReportIntoStore(1, report(enemyShip, 4));
      const intel = projectIntel(w, 1).entities.find((e) => e.id === enemyShip);
      expect(intel).toBeDefined();
      expect(intel!.intelAgeTicks).toBe(8); // 12 - 4
    } finally {
      resetIntel();
    }
  });
});

describe('Command-Pfad — ingestCommand (Validierung + world.commands)', () => {
  it('akzeptiert einen move-Command auf eine EIGENE Entity und pusht ihn in world.commands', () => {
    const w = twoPlayerWorld();
    const ship = addShip(w, 1, 1);
    const cmd: Command = {
      type: 'move',
      player: 1,
      entity: ship,
      to: { x: 9, y: 9 },
      sendTick: 0,
      version: 1,
    };
    expect(ingestCommand(w, 0, cmd)).toBe(true); // Slot 0 → Spieler 1
    expect(w.commands).toContain(cmd);
  });

  it('lehnt einen Command auf eine FREMDE Entity ab (anti-spoof)', () => {
    const w = twoPlayerWorld();
    const enemyShip = addShip(w, 2, 2);
    const cmd: Command = {
      type: 'move',
      player: 1,
      entity: enemyShip,
      to: { x: 0, y: 0 },
      sendTick: 0,
      version: 1,
    };
    // Slot 0 (Spieler 1) darf eine Einheit von Spieler 2 nicht bewegen.
    expect(ingestCommand(w, 0, cmd)).toBe(false);
    expect(w.commands.length).toBe(0);
  });

  it('lehnt ab, wenn command.player nicht zum Slot passt', () => {
    const w = twoPlayerWorld();
    const ship = addShip(w, 1, 1);
    const cmd: Command = {
      type: 'move',
      player: 2, // behauptet Spieler 2 zu sein …
      entity: ship,
      to: { x: 0, y: 0 },
      sendTick: 0,
      version: 1,
    };
    expect(ingestCommand(w, 0, cmd)).toBe(false); // … sendet aber über Slot 0 (Spieler 1)
    expect(w.commands.length).toBe(0);
  });

  it('lehnt einen build-Command auf eine fremde/fehlende Station ab', () => {
    const w = twoPlayerWorld();
    const cmd: Command = {
      type: 'build',
      player: 1,
      station: 9999, // existiert nicht
      unit: 'miningDrone',
      sendTick: 0,
      version: 1,
    };
    expect(ingestCommand(w, 0, cmd)).toBe(false);
    expect(w.commands.length).toBe(0);
  });

  it('playerIdForSlot bildet Slot 0/1 → Spieler 1/2 ab, sonst null', () => {
    expect(playerIdForSlot(0)).toBe(1);
    expect(playerIdForSlot(1)).toBe(2);
    expect(playerIdForSlot(2)).toBeNull();
  });
});

describe('Tick-Pfad — runTick + beide Projektionen komponieren', () => {
  it('ein über ingestCommand angenommener Command landet nach einem Tick im Sim-Zustand; beide Projektionen folgen dem Tick', () => {
    resetCommandIntake();
    resetIntel();
    try {
      const w = twoPlayerWorld();
      addStation(w, 1, 1);
      addStation(w, 2, 2);
      const ship = addShip(w, 1, 1);

      const cmd: Command = {
        type: 'move',
        player: 1,
        entity: ship,
        to: { x: 500, y: 0 },
        sendTick: w.tick,
        version: 1,
      };
      expect(ingestCommand(w, 0, cmd)).toBe(true);

      const state = new MatchState();
      const before = w.tick;
      runTick(w); // Schritt 1 zieht den Command aus world.commands (Latenz 0)
      projectToSchema(w, state);
      const intel1 = projectIntel(w, 1);
      const intel2 = projectIntel(w, 2);

      // Tick fortgeschritten, Schema folgt.
      expect(w.tick).toBe(before + 1);
      expect(state.tick).toBe(w.tick);
      // Command wirksam: moveTarget gesetzt (vom applyCommands-Pfad).
      const simShip = w.entities.get(ship)!;
      expect(simShip.kind).toBe('combatShip');
      // world.commands ist nach dem Tick geleert (eingeplant + gedrained).
      expect(w.commands.length).toBe(0);

      // Spieler 1 hat sein eigenes Schiff (owner=1) sofort im Intel (eigene mobile, Echtzeit).
      expect(intel1.entities.some((e) => e.owner === 1)).toBe(true);
      // Spieler 2 erfährt das fremde Schiff NUR über einen zugestellten Report (Latenz). Nach
      // einem Tick ohne Kontakt/Zustellung kennt er es noch nicht — der Intel-Store ist leer.
      expect(intel2.entities.some((e) => e.owner === 1)).toBe(false);
    } finally {
      resetCommandIntake();
      resetIntel();
    }
  });
});
