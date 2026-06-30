// server/sim/systems/scout.spec.ts
// Verifiziert DIS-90/H1 (Scout-Drohne — Typ + Bau + Perimeter-Modus) und DIS-91/H2
// (Prospector- + Contact-Modus):
//  - ein `build`-Command für scoutDrone reiht (bei gedeckten Kosten) einen Scout
//    in die Station-Build-Queue ein und trägt den gewählten Modus,
//  - eine Perimeter-Scout-Drohne patrouilliert deterministisch kreisförmig um ihre
//    Heimatstation (konstante Distanz, fortlaufender Winkel),
//  - der Scout-Sensor-Radius ist GRÖSSER als der der Mining-Drohne (mehr Aufklärung),
//  - der größere Radius erfasst Kontakte über den Sensor-System-Pfad (B1).
//  - H2 Prospector: ein Prospector-Scout steuert deterministisch ein noch
//    UNBEKANNTES Asteroidenfeld an (nähert sich, reproduzierbar),
//  - H2 Contact: ein Contact-Scout steuert deterministisch Richtung vermuteter
//    Feindaktivität und erzeugt bei Sichtkontakt einen `contact`-Report (Sensor→Report).
//
// Die Bau-Einreihung läuft über den ECHTEN Command-Intake (applyCommands, Schritt 1)
// mit scharfer Netz-Latenz (Command kommt erst nach MIN_LATENCY_TICKS an). Das
// Perimeter-/Prospector-/Contact-Verhalten wird über scoutSystem direkt (Schritt 2
// isoliert) getrieben; der Contact-Report über die Schritt-7-Kette sensors→reports.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWorld, addEntity } from './../world.js';
import { applyCommands, resetCommandIntake } from './../commands.js';
import type { Command } from './../commands.js';
import { scoutSystem, spawnScout } from './scout.js';
import { sensorSystem } from './sensors.js';
import { reportSystem, resetReports, type Report } from './reports.js';
import { BUILD_COST, BUILD_TIME_TICKS, COMMS_CONFIG, MAP, SCOUT, STATS } from './../config.js';
import type { EntityId, ScoutDrone, Station, WorldState } from './../types.js';

beforeEach(() => {
  resetCommandIntake();
  resetReports();
});
afterEach(() => {
  resetCommandIntake();
  resetReports();
});

/** Fügt eine Station mit gegebenem Eisenvorrat hinzu und gibt ihre Id zurück. */
function addStation(w: WorldState, iron: number, x = 0, y = 0, owner = 1, team = 1): number {
  return addEntity(w, {
    kind: 'station',
    pos: { x, y },
    vel: { x: 0, y: 0 },
    owner,
    team,
    hp: 1000,
    maxHp: 1000,
    store: { iron },
    queue: [],
  });
}

/** Baut einen `build`-Command für eine Scout-Drohne mit optionalem Modus. */
function buildScoutCommand(
  station: number,
  opts: { player?: number; mode?: 'perimeter' | 'prospector' | 'contact'; version?: number } = {},
): Command {
  return {
    type: 'build',
    player: opts.player ?? 1,
    station,
    unit: 'scoutDrone',
    mode: opts.mode,
    sendTick: 0,
    version: opts.version ?? 1,
  };
}

function scout(w: WorldState, id: number): ScoutDrone {
  const e = w.entities.get(id);
  if (!e || e.kind !== 'scoutDrone') throw new Error('not a scout');
  return e;
}

describe('Scout-Bau — build-Command reiht einen Scout in die Station-Build-Queue ein', () => {
  it('leistbarer scoutDrone-build zieht Eisen ab und legt einen BuildOrder mit Modus an', () => {
    const w = createWorld(1);
    const stationId = addStation(w, 200);
    w.commands.push(buildScoutCommand(stationId, { mode: 'perimeter' }));

    // E1/DIS-84: echte Latenz — der Command kommt erst nach MIN_LATENCY_TICKS an.
    applyCommands(w); // tick 0: eingeplant
    w.tick += COMMS_CONFIG.MIN_LATENCY_TICKS;
    applyCommands(w); // angekommen & angewandt

    const station = w.entities.get(stationId) as Station;
    expect(station.store.iron).toBe(200 - BUILD_COST.scoutDrone.iron);
    expect(station.queue).toHaveLength(1);
    const order = station.queue[0]!;
    expect(order.unit).toBe('scoutDrone');
    expect(order.remainingTicks).toBe(BUILD_TIME_TICKS.scoutDrone);
    expect(order.cost).toEqual({ iron: BUILD_COST.scoutDrone.iron });
    expect(order.mode).toBe('perimeter');
  });

  it('ohne expliziten Modus greift der Default perimeter', () => {
    const w = createWorld(2);
    const stationId = addStation(w, 200);
    w.commands.push(buildScoutCommand(stationId)); // mode undefined

    applyCommands(w);
    w.tick += COMMS_CONFIG.MIN_LATENCY_TICKS;
    applyCommands(w);

    const station = w.entities.get(stationId) as Station;
    expect(station.queue).toHaveLength(1);
    expect(station.queue[0]!.mode).toBe('perimeter');
  });

  it('unbezahlbarer scoutDrone-build wird nicht eingereiht (kein Abzug)', () => {
    const w = createWorld(3);
    const stationId = addStation(w, BUILD_COST.scoutDrone.iron - 1);
    w.commands.push(buildScoutCommand(stationId));

    applyCommands(w);
    w.tick += COMMS_CONFIG.MIN_LATENCY_TICKS;
    applyCommands(w);

    const station = w.entities.get(stationId) as Station;
    expect(station.queue).toHaveLength(0);
    expect(station.store.iron).toBe(BUILD_COST.scoutDrone.iron - 1);
  });
});

describe('Scout-Sensor-Radius — größer als die Mining-Drohne', () => {
  it('STATS.scoutDrone.sensorRadius > STATS.miningDrone.sensorRadius', () => {
    expect(STATS.scoutDrone.sensorRadius).toBeGreaterThan(STATS.miningDrone.sensorRadius);
  });

  it('eine gespawnte Scout-Drohne trägt den größeren Sensor-Radius aus config', () => {
    const w = createWorld(4);
    const stationId = addStation(w, 0, 0, 0);
    const station = w.entities.get(stationId) as Station;
    spawnScout(w, station, 'perimeter');
    const s = [...w.entities.values()].find((e) => e.kind === 'scoutDrone') as ScoutDrone;
    expect(s.sensorRadius).toBe(STATS.scoutDrone.sensorRadius);
    expect(s.sensorRadius).toBeGreaterThan(STATS.miningDrone.sensorRadius);
    expect(s.homeStation).toBe(stationId);
    expect(s.mode).toBe('perimeter');
  });
});

describe('Perimeter-Modus — deterministische kreisförmige Patrouille um die Heimatstation', () => {
  it('hält ~konstante Distanz zur Heimatstation und der Winkel rückt fort', () => {
    const w = createWorld(5);
    const homeX = 500;
    const homeY = -300;
    const stationId = addStation(w, 0, homeX, homeY);
    const station = w.entities.get(stationId) as Station;
    spawnScout(w, station, 'perimeter');
    const s = [...w.entities.values()].find((e) => e.kind === 'scoutDrone') as ScoutDrone;
    const scoutId = s.id;

    const R = SCOUT.PERIMETER_RADIUS;
    const distToHome = (sc: ScoutDrone): number =>
      Math.hypot(sc.pos.x - homeX, sc.pos.y - homeY);

    // Über viele Ticks bleibt die Distanz exakt auf dem Bahnradius (geschlossene Form).
    let prevAngle = scout(w, scoutId).patrolAngle;
    for (let i = 0; i < 50; i++) {
      scoutSystem(w);
      const sc = scout(w, scoutId);
      expect(distToHome(sc)).toBeCloseTo(R, 6);
      // Winkel rückt jeden Tick um den festen Schritt vor (modulo 2π).
      const expected = (prevAngle + SCOUT.PERIMETER_ANGULAR_STEP) % (Math.PI * 2);
      expect(sc.patrolAngle).toBeCloseTo(expected, 9);
      prevAngle = sc.patrolAngle;
    }
  });

  it('ist deterministisch reproduzierbar (gleiche Startlage → gleiche Bahn)', () => {
    const run = (): { x: number; y: number; angle: number } => {
      const w = createWorld(6);
      const stationId = addStation(w, 0, 100, 100);
      const station = w.entities.get(stationId) as Station;
      spawnScout(w, station, 'perimeter');
      const id = ([...w.entities.values()].find((e) => e.kind === 'scoutDrone') as ScoutDrone).id;
      for (let i = 0; i < 37; i++) scoutSystem(w);
      const sc = scout(w, id);
      return { x: sc.pos.x, y: sc.pos.y, angle: sc.patrolAngle };
    };
    expect(run()).toEqual(run());
  });

  it('F-010: bei randnaher Heimatstation bleibt die Perimeter-Bahn in der Arena (|pos| <= MAP.R)', () => {
    const w = createWorld(9);
    // Heimatstation nahe der Arena-Wand: home-Distanz + PERIMETER_RADIUS > MAP.R, die
    // ungeklemmte geschlossene Bahn würde den Scout also aus der Arena tragen.
    const homeX = MAP.R - 100;
    const stationId = addStation(w, 0, homeX, 0);
    const station = w.entities.get(stationId) as Station;
    spawnScout(w, station, 'perimeter');
    const id = ([...w.entities.values()].find((e) => e.kind === 'scoutDrone') as ScoutDrone).id;
    expect(homeX + SCOUT.PERIMETER_RADIUS).toBeGreaterThan(MAP.R); // ungeklemmt ragte es raus

    // Eine volle Umrundung: an KEINEM Tick verlässt der Scout die Arena (F-010-Clamp).
    const steps = Math.ceil((Math.PI * 2) / SCOUT.PERIMETER_ANGULAR_STEP) + 5;
    for (let i = 0; i < steps; i++) {
      scoutSystem(w);
      const sc = scout(w, id);
      expect(Math.hypot(sc.pos.x, sc.pos.y)).toBeLessThanOrEqual(MAP.R + 1e-6);
    }
  });

  it('bei zerstörter Heimatstation hält der Scout (keine Bewegung)', () => {
    const w = createWorld(7);
    const stationId = addStation(w, 0, 0, 0);
    const station = w.entities.get(stationId) as Station;
    spawnScout(w, station, 'perimeter');
    const s = [...w.entities.values()].find((e) => e.kind === 'scoutDrone') as ScoutDrone;
    const id = s.id;
    // erst patrouillieren, dann Heimatstation entfernen
    scoutSystem(w);
    const before = { x: scout(w, id).pos.x, y: scout(w, id).pos.y };
    w.entities.delete(stationId);
    scoutSystem(w);
    const after = scout(w, id);
    expect(after.pos.x).toBe(before.x);
    expect(after.pos.y).toBe(before.y);
    expect(after.vel).toEqual({ x: 0, y: 0 });
  });
});

describe('Scout speist Kontakte über das Sensor-System ein (größerer Radius = mehr Aufklärung)', () => {
  it('erfasst eine fremde Einheit, die nur dank des größeren Scout-Radius in Sicht liegt', () => {
    const w = createWorld(8);
    // Station des Scouts im Zentrum; der Scout patrouilliert NICHT (wir setzen Pos direkt).
    const stationId = addStation(w, 0, 0, 0, 1, 1);
    const station = w.entities.get(stationId) as Station;
    spawnScout(w, station, 'perimeter');
    const s = [...w.entities.values()].find((e) => e.kind === 'scoutDrone') as ScoutDrone;
    s.pos = { x: 0, y: 0 };

    // Ziel in einer Distanz, die GRÖSSER als der Mining-Radius, aber KLEINER als der
    // Scout-Radius ist → nur der Scout darf es sehen.
    const mid = (STATS.miningDrone.sensorRadius + STATS.scoutDrone.sensorRadius) / 2;
    const targetId = addEntity(w, {
      kind: 'combatShip',
      pos: { x: mid, y: 0 },
      vel: { x: 0, y: 0 },
      owner: 2,
      team: 2,
      hp: 100,
      speed: 1,
      sensorRadius: 10,
      weapon: { range: 50, damage: 0, fireRateTicks: 30, cooldownTicks: 0 },
      moveTarget: null,
    });

    sensorSystem(w);

    const sensors = scout(w, s.id).sensors;
    expect(sensors).toBeDefined();
    expect(sensors!.contacts.has(targetId)).toBe(true);
    // Sanity: mid liegt außerhalb des Mining-Radius (der Scout sieht echt mehr).
    expect(mid).toBeGreaterThan(STATS.miningDrone.sensorRadius);
    expect(mid).toBeLessThan(STATS.scoutDrone.sensorRadius);
  });
});

/** Fügt ein Asteroidenfeld an `(x,y)` mit `ore` hinzu und gibt seine Id zurück. */
function addAsteroid(w: WorldState, x: number, y: number, ore = 500): EntityId {
  return addEntity(w, { kind: 'asteroid', pos: { x, y }, vel: { x: 0, y: 0 }, ore, oreMax: 500 });
}

/** Fügt ein feindliches CombatShip (team 2) an `(x,y)` hinzu. */
function addEnemyShip(w: WorldState, x: number, y: number): EntityId {
  return addEntity(w, {
    kind: 'combatShip',
    pos: { x, y },
    vel: { x: 0, y: 0 },
    owner: 2,
    team: 2,
    hp: 100,
    speed: 0, // ortsfest für stabile Zielgeometrie im Test
    sensorRadius: 10,
    weapon: { range: 0, damage: 0, fireRateTicks: 30, cooldownTicks: 0 },
    moveTarget: null,
  });
}

/** Setzt einen frisch gespawnten Scout in einen gewünschten Modus + Position. */
function placeScout(
  w: WorldState,
  station: Station,
  mode: 'prospector' | 'contact',
  x: number,
  y: number,
): ScoutDrone {
  spawnScout(w, station, mode);
  const s = [...w.entities.values()].find((e) => e.kind === 'scoutDrone') as ScoutDrone;
  s.pos = { x, y };
  return s;
}

/** Alle `contact`-Reports aus der Queue (Queue-Reihenfolge). */
function contactReports(w: WorldState): Report[] {
  return w.messageQueue
    .filter((m) => m.payload.kind === 'report')
    .map((m) => (m.payload as { kind: 'report'; report: Report }).report)
    .filter((r) => r.eventType === 'contact');
}

describe('Prospector-Modus — steuert deterministisch ein noch unbekanntes Asteroidenfeld an', () => {
  it('nähert sich dem nächsten unbekannten Feld und ist reproduzierbar', () => {
    const setup = () => {
      const w = createWorld(20);
      const stationId = addStation(w, 0, 0, 0, 1, 1);
      const station = w.entities.get(stationId) as Station;
      // Zwei Felder: das nähere (300) liegt AUSSERHALB des Scout-Radius (240), bleibt
      // also „unbekannt", während der Scout es ansteuert.
      const near = addAsteroid(w, 300, 0);
      addAsteroid(w, 900, 0); // weiter weg
      const s = placeScout(w, station, 'prospector', 0, 0);
      return { w, s, near };
    };

    const { w, s, near } = setup();
    const startDist = Math.hypot(s.pos.x - 300, s.pos.y);
    // Das nahe Feld liegt anfangs außerhalb des Scout-Radius → unbekannt.
    expect(startDist).toBeGreaterThan(STATS.scoutDrone.sensorRadius);

    for (let i = 0; i < 10; i++) scoutSystem(w);

    const moved = scout(w, s.id);
    // Bewegt sich deterministisch GENAU auf das nahe Feld zu (x wächst Richtung 300, y bleibt 0).
    expect(moved.pos.x).toBeGreaterThan(0);
    expect(moved.pos.x).toBeLessThanOrEqual(300);
    expect(moved.pos.y).toBeCloseTo(0, 9);
    const newDist = Math.hypot(moved.pos.x - 300, moved.pos.y);
    expect(newDist).toBeLessThan(startDist); // kam dem unbekannten Feld näher
    void near;

    // Reproduzierbar: gleiche Startlage → identische Position.
    const second = setup();
    for (let i = 0; i < 10; i++) scoutSystem(second.w);
    const moved2 = scout(second.w, second.s.id);
    expect({ x: moved2.pos.x, y: moved2.pos.y }).toEqual({ x: moved.pos.x, y: moved.pos.y });
  });

  it('ein bereits erfasstes (bekanntes) Feld ist kein Ziel mehr — der Scout wendet sich dem nächsten unbekannten zu', () => {
    const w = createWorld(21);
    const stationId = addStation(w, 0, 0, 0, 1, 1);
    const station = w.entities.get(stationId) as Station;
    // Nahes Feld INNERHALB des Scout-Radius → wird beim ersten Sensor-Tick „bekannt".
    const knownField = addAsteroid(w, 100, 0);
    // Fernes Feld außerhalb → bleibt unbekanntes Ziel.
    addAsteroid(w, 0, 900);
    const s = placeScout(w, station, 'prospector', 0, 0);

    // Sensor-Tick macht das nahe Feld bekannt (liegt im Scout-Radius 240).
    sensorSystem(w);
    expect(scout(w, s.id).sensors!.contacts.has(knownField)).toBe(true);

    // Jetzt steuert der Prospector NICHT das bekannte (nahe) Feld an, sondern das
    // unbekannte ferne (+y) — die y-Komponente wächst, x bleibt nahe 0.
    for (let i = 0; i < 10; i++) scoutSystem(w);
    const moved = scout(w, s.id);
    expect(moved.pos.y).toBeGreaterThan(0);
    expect(Math.abs(moved.pos.x)).toBeLessThan(1);
  });
});

describe('Contact-Modus — steuert Richtung Feind und erzeugt bei Sichtkontakt einen contact-Report', () => {
  it('fährt deterministisch auf den nächsten Feind zu und meldet bei Sichtkontakt', () => {
    const w = createWorld(22);
    const stationId = addStation(w, 0, 0, 0, 1, 1); // Report-Senke des Scout-Owners
    const station = w.entities.get(stationId) as Station;
    // Feind klar außerhalb des Scout-Radius (240) platzieren → erst hinfahren.
    const enemy = addEnemyShip(w, 1000, 0);
    const s = placeScout(w, station, 'contact', 0, 0);

    const distTo = () => Math.hypot(scout(w, s.id).pos.x - 1000, scout(w, s.id).pos.y);
    const startDist = distTo();
    expect(startDist).toBeGreaterThan(STATS.scoutDrone.sensorRadius); // anfangs kein Kontakt

    // Erst ein paar Ticks: noch kein Kontakt, aber der Scout nähert sich deterministisch.
    for (let i = 0; i < 50; i++) scoutSystem(w);
    const afterApproach = scout(w, s.id);
    expect(afterApproach.pos.x).toBeGreaterThan(0);
    expect(afterApproach.pos.y).toBeCloseTo(0, 9); // gerade Linie auf den Feind
    expect(distTo()).toBeLessThan(startDist);

    // Genug Ticks, bis der Feind im Scout-Radius liegt; dann sensors→reports laufen.
    let producedContact = false;
    for (let i = 0; i < 800 && !producedContact; i++) {
      scoutSystem(w);
      sensorSystem(w);
      reportSystem(w);
      if (contactReports(w).some((r) => r.entityId === enemy)) producedContact = true;
      w.tick++;
    }
    expect(producedContact).toBe(true);

    // Der gemeldete Kontakt stammt vom Scout (senderId == Scout) und betrifft den Feind.
    const cr = contactReports(w).find((r) => r.entityId === enemy)!;
    expect(cr.senderId).toBe(s.id);
    expect(cr.eventType).toBe('contact');
  });

  it('ohne Feind hält der Contact-Scout (keine Bewegung)', () => {
    const w = createWorld(23);
    const stationId = addStation(w, 0, 0, 0, 1, 1);
    const station = w.entities.get(stationId) as Station;
    const s = placeScout(w, station, 'contact', 50, 50);
    const before = { x: s.pos.x, y: s.pos.y };
    scoutSystem(w);
    const after = scout(w, s.id);
    expect(after.pos.x).toBe(before.x);
    expect(after.pos.y).toBe(before.y);
    expect(after.vel).toEqual({ x: 0, y: 0 });
  });
});
