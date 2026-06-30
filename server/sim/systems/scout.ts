// server/sim/systems/scout.ts
// Autonomes Verhalten der Scout-Drohne (DIS-90/H1, DIS-A-14 §Scout-Drohnen) —
// Pipeline-Schritt 2 (Einheiten/Orders). Belegt den bisher leeren No-op-Stub
// `unitsAndOrders` der Pipeline für die Scout-Logik; die Pipeline ruft
// AUSSCHLIESSLICH diese Implementierung (kein paralleler Pfad).
//
// Scouts sind AUTONOM, NICHT direkt per move-Command steuerbar (wie miningDrone,
// DIS-A-14). Sie folgen regelbasiert ihrem `mode`:
//   - perimeter  : kreisförmige Patrouille um die Heimatstation (H1)
//   - prospector : steuert deterministisch das nächste NOCH UNBEKANNTE Asteroidenfeld
//                  an, um Ressourcen aufzuklären (H2, hier implementiert)
//   - contact    : steuert deterministisch Richtung vermuteter GEGNERISCHER Aktivität
//                  (Stationen/Schiffe), um Feindkontakte zu erzeugen (H2, hier impl.)
//
// Der größere Sensor-Radius (config: STATS.scoutDrone.sensorRadius > miningDrone)
// fließt UNVERÄNDERT über den bestehenden `sensorSystem` (Schritt 7) in die lokale
// Sensor-/Report-Kette — Scouts sind dort regulär sensorfähig (DIS-A-41), und mit
// H2 ist der Scout auch im `reportSystem` (B2) Beobachter: kommt ein Feind in den
// Scout-Radius, erzeugt die bestehende Sensor→Report-Kette einen `contact`-Report.
// HIER wird NUR die Position bewegt; nichts gemeldet/in die Queue eingespielt
// (kein paralleler Report-Pfad).
//
// „Unbekanntes" Feld (prospector): Es gibt KEIN Discovery-Flag am Asteroiden
// (types.ts). Heuristik (deterministisch): ein Asteroid mit `ore > 0` gilt für DIESEN
// Scout als unbekannt, solange er NICHT in seiner eigenen lokalen Sensor-Kontaktliste
// (`sensors.contacts`) liegt — also noch nie im Scout-Radius war / aktuell nicht ist.
// Sobald der Scout das Feld erfasst (Schritt 7), ist es „bekannt" und der Scout wählt
// das nächste unbekannte. Eine match-/spielerweite Discovery-Persistenz wäre ein
// Folge-Ticket (Intel-Store); für die autonome Zielwahl genügt der lokale Sensor.
//
// Ziel-Steuerung (prospector/contact): Scouts nutzen die REALEN Positionen
// (Sim-Wahrheit, DIS-A-41 — Autopilot/Sensorik laufen auf der untersten Ebene, nicht
// auf verzögertem Intel) und fahren über DIESELBE Steering-Integration wie movement.ts
// (`integrateToward`, `speed`-Schritt) — kein paralleler Bewegungspfad, kein
// move-Command (Scouts bleiben nicht direkt steuerbar).
//
// Determinismus (verbindlich, .claude/rules/typescript-sim.md): kein Math.random,
// kein Date.now. Die Perimeter-Bahn ist eine GESCHLOSSENE Form aus `patrolAngle`;
// prospector/contact wählen ihr Ziel rein aus dem Weltzustand mit STABILEM Tie-Break
// (kleinste Distanz, dann kleinste EntityId) — iterations-/PRNG-unabhängig.

import { MAP, SCOUT, STATS } from '../config.js';
import { addEntity } from '../world.js';
import { clampToArena } from './movement.js';
import type { Entity, ScoutDrone, ScoutMode, Station, Vec2, WorldState } from '../types.js';

/** Sub-Tick-Epsilon: näher als das gilt als „am Ziel" (wie movement.ts). */
const ARRIVE_EPSILON = 1e-6;

/** Quadrierte Distanz zwischen zwei Punkten (kein sqrt für reine Vergleiche). */
function distSq(a: Vec2, b: Vec2): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return dx * dx + dy * dy;
}

/**
 * Bewegt `pos` einen `speed`-Schritt Richtung `target` und hält `vel` konsistent
 * (vel = tatsächliche Tick-Verschiebung). Identische Integration wie movement.ts —
 * kein paralleler Bewegungspfad. Klemmt anschließend radial auf die harte Arena-Wand
 * (`r ≤ MAP.R`, DIS-37). Gibt true zurück, wenn das Ziel in diesem Tick erreicht wurde.
 */
function steerToward(scout: ScoutDrone, target: Vec2): boolean {
  const pos = scout.pos;
  const vel = scout.vel;
  const dx = target.x - pos.x;
  const dy = target.y - pos.y;
  const dist = Math.hypot(dx, dy);
  let arrived = false;
  if (dist <= ARRIVE_EPSILON || dist <= scout.speed) {
    pos.x = target.x;
    pos.y = target.y;
    vel.x = 0;
    vel.y = 0;
    arrived = true;
  } else {
    const stepX = (dx / dist) * scout.speed;
    const stepY = (dy / dist) * scout.speed;
    pos.x += stepX;
    pos.y += stepY;
    vel.x = stepX;
    vel.y = stepY;
  }
  // Harte Arena-Wand (DIS-37) über den gemeinsamen Helfer (F-010, kein dupl. Clamp).
  clampToArena(pos, MAP.R);
  return arrived;
}

/** Scout hält Position (kein Ziel): vel auf null. */
function holdPosition(scout: ScoutDrone): void {
  scout.vel.x = 0;
  scout.vel.y = 0;
}

/**
 * Winkel auf [0, 2π) normalisieren, damit `patrolAngle` über lange Matches nicht
 * unbeschränkt wächst (numerisch stabil, deterministisch). Reiner Modulo, kein PRNG.
 */
function wrapAngle(a: number): number {
  const twoPi = Math.PI * 2;
  let r = a % twoPi;
  if (r < 0) r += twoPi;
  return r;
}

/**
 * Spawnt eine fertiggebaute Scout-Drohne beim Owner an der Stationsposition
 * (analog zu miningDrone/combatShip in economy.ts). Stats aus `STATS.scoutDrone`
 * (größerer Sensor-Radius als die Mining-Drohne). `homeStation` = bauende Station,
 * `mode` = beim Bau gewählter Modus, `patrolAngle` startet deterministisch bei 0.
 */
export function spawnScout(w: WorldState, station: Station, mode: ScoutMode): void {
  const stats = STATS.scoutDrone;
  addEntity(w, {
    kind: 'scoutDrone',
    pos: { x: station.pos.x, y: station.pos.y },
    vel: { x: 0, y: 0 },
    owner: station.owner,
    team: station.team,
    hp: stats.hp,
    speed: stats.speed,
    sensorRadius: stats.sensorRadius,
    homeStation: station.id,
    mode,
    patrolAngle: 0,
  });
}

/**
 * Pipeline-Schritt 2 (Scout-Anteil): treibt jede Scout-Drohne genau einen Tick
 * gemäß ihrem `mode`. Iteration in Insertion-Order; die Bewegung jeder Drohne
 * hängt nur an ihrem eigenen Zustand + ihrer Heimatstation (iterationsunabhängig).
 */
export function scoutSystem(w: WorldState): void {
  for (const e of w.entities.values()) {
    if (e.kind !== 'scoutDrone') continue;
    stepScout(w, e);
  }
}

/** Ein autonomer Schritt für eine einzelne Scout-Drohne. */
function stepScout(w: WorldState, scout: ScoutDrone): void {
  switch (scout.mode) {
    case 'perimeter':
      stepPerimeter(w, scout);
      return;
    case 'prospector':
      stepProspector(w, scout);
      return;
    case 'contact':
      stepContact(w, scout);
      return;
  }
}

/**
 * Resource Prospector (DIS-A-14 §Scout-Drohnen): steuert deterministisch das
 * nächste NOCH UNBEKANNTE Asteroidenfeld an, um Ressourcen aufzuklären. „Unbekannt"
 * = Asteroid mit `ore > 0`, der NICHT in der eigenen lokalen Sensor-Kontaktliste
 * dieses Scouts liegt (noch nie / aktuell nicht im Scout-Radius). Sobald der Scout
 * das Feld erfasst (Schritt 7), fällt es aus der Zielmenge und der Scout wählt das
 * nächste unbekannte. Zielwahl: kleinste Distanz, Tie-Break kleinste EntityId. Sind
 * alle Felder bekannt (oder existiert keines), hält der Scout (kein Math.random).
 * Die Sensor-/Report-Einspeisung der aufgeklärten Felder bleibt Schritt 7.
 */
function stepProspector(w: WorldState, scout: ScoutDrone): void {
  const target = pickNearestUnknownField(w, scout);
  if (target === null) {
    holdPosition(scout);
    return;
  }
  steerToward(scout, target.pos);
}

/**
 * Contact Scout: steuert deterministisch Richtung der nächsten vermuteten
 * GEGNERISCHEN Aktivität (feindliche Station/Schiff/Drohne — anderes Team, keine
 * neutralen Asteroiden), um Feindkontakte zu erzeugen. Fährt auf die REALE Position
 * des nächsten Feindes zu (Sim-Wahrheit, DIS-A-41 — Autopilot, nicht verzögertes
 * Intel); kommt der Feind dabei in den Scout-Radius, erzeugt die bestehende
 * Sensor→Report-Kette (Schritt 7, B1/B2) einen `contact`-Report — HIER wird NICHTS
 * gemeldet. Zielwahl: kleinste Distanz, Tie-Break kleinste EntityId; kein Feind →
 * Halt (kein Math.random).
 */
function stepContact(w: WorldState, scout: ScoutDrone): void {
  const target = pickNearestEnemy(w, scout);
  if (target === null) {
    holdPosition(scout);
    return;
  }
  steerToward(scout, target.pos);
}

/**
 * Nächstes für DIESEN Scout unbekanntes Asteroidenfeld (`ore > 0`, NICHT in
 * `scout.sensors.contacts`). Tie-Break: kleinste Distanz, dann kleinste EntityId.
 * Map in Insertion-Order iteriert; der explizite ID-Tie-Break macht die Auswahl
 * iterationsunabhängig deterministisch. `null`, wenn alle Felder bekannt/keine da.
 */
function pickNearestUnknownField(w: WorldState, scout: ScoutDrone): Entity | null {
  const known = scout.sensors?.contacts;
  let best: Entity | null = null;
  let bestDistSq = Infinity;
  for (const e of w.entities.values()) {
    if (e.kind !== 'asteroid') continue;
    if (e.ore <= 0) continue;
    if (known?.has(e.id)) continue; // bereits aufgeklärt → nicht mehr Ziel
    const d = distSq(scout.pos, e.pos);
    if (d < bestDistSq || (d === bestDistSq && (best === null || e.id < best.id))) {
      best = e;
      bestDistSq = d;
    }
  }
  return best;
}

/**
 * Nächste vermutete feindliche Einheit (anderes Team; Stationen/Schiffe/Drohnen,
 * KEINE teamlosen Asteroiden). Tie-Break: kleinste Distanz, dann kleinste EntityId.
 * Map in Insertion-Order; expliziter ID-Tie-Break → iterationsunabhängig. `null`,
 * wenn kein Feind existiert.
 */
function pickNearestEnemy(w: WorldState, scout: ScoutDrone): Entity | null {
  let best: Entity | null = null;
  let bestDistSq = Infinity;
  for (const e of w.entities.values()) {
    if (e.kind === 'asteroid') continue; // neutral, kein Feind
    if (e.id === scout.id) continue;
    if (e.team === scout.team) continue; // eigene/verbündete Einheit
    const d = distSq(scout.pos, e.pos);
    if (d < bestDistSq || (d === bestDistSq && (best === null || e.id < best.id))) {
      best = e;
      bestDistSq = d;
    }
  }
  return best;
}

/**
 * Perimeter-Modus: deterministische kreisförmige Patrouille um die Heimatstation.
 * `patrolAngle` rückt pro Tick um `SCOUT.PERIMETER_ANGULAR_STEP` vor; die Position
 * ist die geschlossene Form `home + R·(cosθ, sinθ)` mit `R = SCOUT.PERIMETER_RADIUS`.
 * `vel` = tatsächliche Tick-Verschiebung (konsistent für Sensor/Interpolation).
 * Existiert die Heimatstation nicht mehr, hält der Scout (kein Bezugspunkt) —
 * keine Bewegung, kein Fehler.
 */
function stepPerimeter(w: WorldState, scout: ScoutDrone): void {
  const home = w.entities.get(scout.homeStation);
  if (!home || home.kind !== 'station') {
    scout.vel.x = 0;
    scout.vel.y = 0;
    return;
  }
  scout.patrolAngle = wrapAngle(scout.patrolAngle + SCOUT.PERIMETER_ANGULAR_STEP);
  const R = SCOUT.PERIMETER_RADIUS;
  const next: Vec2 = {
    x: home.pos.x + R * Math.cos(scout.patrolAngle),
    y: home.pos.y + R * Math.sin(scout.patrolAngle),
  };
  // F-010: die geschlossene Perimeter-Bahn umgeht sonst die Arena-Wand. Erst `next`
  // an die Wand klemmen, DANN `vel` aus der (geklemmten) tatsächlichen Verschiebung
  // ableiten — sonst könnte eine randnahe/rand-überschreitende Heimatstation den Scout
  // aus der Arena tragen. Konsistent mit movementSystem (gemeinsamer Helfer).
  clampToArena(next, MAP.R);
  scout.vel.x = next.x - scout.pos.x;
  scout.vel.y = next.y - scout.pos.y;
  scout.pos.x = next.x;
  scout.pos.y = next.y;
}
