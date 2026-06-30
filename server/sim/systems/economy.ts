// server/sim/systems/economy.ts
// Pipeline-Schritt 5: Wirtschaft / Mining-Loop (DIS-60). Ersetzt den DIS-57
// No-op-Stub `economySystem` — die Pipeline ruft AUSSCHLIESSLICH diese
// Implementierung (kein paralleler Pfad).
//
// Treibt die deterministische Mining-FSM jeder miningDrone:
//   idle → toField → mining → toHome → unloading → idle
// Bewegung selbst liegt in `movementSystem` (Schritt 3, DIS-59): economy setzt
// nur `mineState`/`targetField`, die Drohne fährt über die DORTIGE Integration zu
// Feld bzw. Heimstation (kein duplizierter Bewegungspfad). Da movement (Schritt 3)
// VOR economy (Schritt 5) läuft, prüft economy die Ankunft anhand der bereits in
// diesem Tick integrierten Position.
//
// Determinismus: Feldwahl per Distanz mit Tie-Break kleinste EntityId (kein
// Math.random). Map wird in Insertion-Order iteriert.
// Reflektierte Namen (mineState-Werte, store, cargo, cargoCap, miningRate,
// homeStation, targetField, Resource-Key 'iron') NICHT umbenennen.

import type { Asteroid, BuildOrder, MiningDrone, Station, Vec2, WorldState } from '../types.js';
import { addEntity, removeEntity } from '../world.js';
import { STATS } from '../config.js';
import { spawnScout } from './scout.js';

/** „Am Ziel" — gleiche Toleranz wie die Bewegungs-Integration (DIS-59). */
const ARRIVE_EPSILON = 1e-6;

/** Quadrierte Distanz zwischen zwei Punkten (kein sqrt nötig für Vergleiche). */
function distSq(a: Vec2, b: Vec2): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return dx * dx + dy * dy;
}

/** true, wenn `pos` praktisch auf `target` liegt (innerhalb ARRIVE_EPSILON). */
function arrivedAt(pos: Vec2, target: Vec2): boolean {
  return distSq(pos, target) <= ARRIVE_EPSILON * ARRIVE_EPSILON;
}

/**
 * Wählt das nächste nicht-leere (ore > 0) Asteroidenfeld für die Drohne:
 * kleinste Distanz, Tie-Break kleinste EntityId. Map wird in Insertion-Order
 * iteriert; der explizite ID-Tie-Break macht die Auswahl unabhängig von
 * Iterationsreihenfolge deterministisch. Gibt null, wenn kein Feld mit Erz übrig.
 */
function pickNearestField(w: WorldState, drone: MiningDrone): Asteroid | null {
  let best: Asteroid | null = null;
  let bestDistSq = Infinity;
  for (const e of w.entities.values()) {
    if (e.kind !== 'asteroid') continue;
    if (e.ore <= 0) continue;
    const d = distSq(drone.pos, e.pos);
    if (d < bestDistSq || (d === bestDistSq && (best === null || e.id < best.id))) {
      best = e;
      bestDistSq = d;
    }
  }
  return best;
}

/**
 * Deterministische Ausweich-Heimatstation einer Drohne, wenn ihre `homeStation`
 * zerstört wurde (F-031): die überlebende Station DESSELBEN Owners mit der kleinsten
 * EntityId. Map in Insertion-Order iteriert, expliziter ID-Tie-Break →
 * iterationsunabhängig. `null`, wenn der Owner keine Station mehr besitzt.
 */
function pickFallbackHome(w: WorldState, drone: MiningDrone): Station | null {
  let best: Station | null = null;
  for (const e of w.entities.values()) {
    if (e.kind !== 'station' || e.owner !== drone.owner) continue;
    if (best === null || e.id < best.id) best = e;
  }
  return best;
}

/**
 * Schritt 5 der Pipeline: treibt die Mining-FSM jeder Drohne und verarbeitet die
 * Build-Queue jeder Station — genau einen Tick. Erweiterung der DIS-60-Logik (kein
 * paralleler Pfad). Stationen werden VOR den Drohnen in Insertion-Order iteriert;
 * neu gespawnte Einheiten (über addEntity) landen am Ende der Map und werden erst
 * im nächsten Tick von der Drohnen-Schleife erfasst — keine Iteration über frisch
 * Eingefügtes im selben Tick.
 */
export function economySystem(w: WorldState): void {
  // Stationen zuerst: Build-Queue herunterticken und ggf. Einheit spawnen.
  // Snapshot der Stationen, damit das Spawnen während der Iteration die laufende
  // values()-Iteration nicht stört.
  const stations: Station[] = [];
  for (const e of w.entities.values()) {
    if (e.kind === 'station') stations.push(e);
  }
  for (const s of stations) stepBuildQueue(w, s);

  for (const e of w.entities.values()) {
    if (e.kind !== 'miningDrone') continue;
    stepDrone(w, e);
  }
}

/**
 * Verarbeitet die Build-Queue einer Station um einen Tick: dekrementiert
 * `remainingTicks` des ERSTEN Eintrags; erreicht er 0, spawnt die Einheit beim
 * Owner (Position an der Station) und der Eintrag wird vorne entfernt. Kosten
 * wurden bereits beim Einreihen abgezogen (commands.ts).
 */
function stepBuildQueue(w: WorldState, station: Station): void {
  const order = station.queue[0];
  if (order === undefined) return;
  if (order.remainingTicks > 0) {
    order.remainingTicks -= 1;
  }
  if (order.remainingTicks <= 0) {
    spawnUnit(w, station, order);
    station.queue.shift();
  }
}

/** Spawnt die fertiggebaute Einheit beim Owner an der Stationsposition. */
function spawnUnit(w: WorldState, station: Station, order: BuildOrder): void {
  const pos: Vec2 = { x: station.pos.x, y: station.pos.y };
  const unit = order.unit;
  if (unit === 'scoutDrone') {
    // Scout-Bau (DIS-90/H1): Spawn-Logik + Default-Modus liegen in scout.ts —
    // kein paralleler Pfad. Default `'perimeter'`, falls die Order keinen Modus trägt.
    spawnScout(w, station, order.mode ?? 'perimeter');
    return;
  }
  if (unit === 'miningDrone') {
    const stats = STATS.miningDrone;
    addEntity(w, {
      kind: 'miningDrone',
      pos,
      vel: { x: 0, y: 0 },
      owner: station.owner,
      team: station.team,
      hp: stats.hp,
      speed: stats.speed,
      cargo: 0,
      cargoCap: stats.cargoCap,
      miningRate: stats.miningRate,
      sensorRadius: stats.sensorRadius,
      homeStation: station.id,
      mineState: 'idle',
      targetField: null,
    });
    return;
  }
  // combatShip
  const stats = STATS.combatShip;
  addEntity(w, {
    kind: 'combatShip',
    pos,
    vel: { x: 0, y: 0 },
    owner: station.owner,
    team: station.team,
    hp: stats.hp,
    speed: stats.speed,
    sensorRadius: stats.sensorRadius,
    weapon: {
      range: stats.weapon.range,
      damage: stats.weapon.damage,
      fireRateTicks: stats.weapon.fireRateTicks,
      cooldownTicks: stats.weapon.cooldownTicks,
    },
    moveTarget: null,
  });
}

/** Ein FSM-Schritt für eine einzelne Drohne. */
function stepDrone(w: WorldState, drone: MiningDrone): void {
  switch (drone.mineState) {
    case 'idle': {
      const field = pickNearestField(w, drone);
      if (field === null) return; // kein Erz übrig: bleibt idle
      drone.targetField = field.id;
      drone.mineState = 'toField';
      return;
    }

    case 'toField': {
      const field = drone.targetField === null ? null : w.entities.get(drone.targetField);
      // Ziel verschwunden oder leer geworden: zurück zu idle (Neuwahl nächsten Tick).
      if (!field || field.kind !== 'asteroid' || field.ore <= 0) {
        drone.targetField = null;
        drone.mineState = 'idle';
        return;
      }
      // Bewegung erfolgt in movementSystem (Schritt 3). Bei Ankunft → mining.
      if (arrivedAt(drone.pos, field.pos)) {
        drone.mineState = 'mining';
      }
      return;
    }

    case 'mining': {
      const field = drone.targetField === null ? null : w.entities.get(drone.targetField);
      if (!field || field.kind !== 'asteroid') {
        // Feld weg → mit dem heimfahren, was bereits im Frachtraum ist.
        drone.targetField = null;
        drone.mineState = drone.cargo > 0 ? 'toHome' : 'idle';
        return;
      }
      // Erz → Fracht verschieben, begrenzt durch Rate, freie Fracht und vorhandenes Erz.
      const free = drone.cargoCap - drone.cargo;
      const amount = Math.min(drone.miningRate, free, field.ore);
      if (amount > 0) {
        field.ore -= amount;
        drone.cargo += amount;
      }
      if (field.ore <= 0) {
        // Feld erschöpft: entfernen und Ziel räumen.
        removeEntity(w, field.id);
        drone.targetField = null;
      }
      // Voll oder Feld leer → heim.
      if (drone.cargo >= drone.cargoCap || field.ore <= 0) {
        drone.mineState = 'toHome';
      }
      return;
    }

    case 'toHome': {
      let home = w.entities.get(drone.homeStation);
      if (!home || home.kind !== 'station') {
        // F-031: Heimatstation zerstört. Ohne Ausweichziel bliebe die Drohne dauerhaft
        // im Zustand `toHome` hängen (movement findet kein Ziel, economy tat nichts).
        // Deterministisch auf eine überlebende eigene Station ausweichen; besitzt der
        // Owner keine Station mehr, die Frachtfahrt ergebnislos beenden → idle.
        const fallback = pickFallbackHome(w, drone);
        if (fallback === null) {
          drone.mineState = 'idle';
          return;
        }
        drone.homeStation = fallback.id;
        home = fallback;
      }
      if (arrivedAt(drone.pos, home.pos)) {
        drone.mineState = 'unloading';
      }
      return;
    }

    case 'unloading': {
      const home = w.entities.get(drone.homeStation);
      if (home && home.kind === 'station') {
        (home as Station).store.iron += drone.cargo;
        drone.cargo = 0;
      }
      drone.mineState = 'idle';
      return;
    }
  }
}
