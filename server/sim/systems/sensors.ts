// server/sim/systems/sensors.ts
// Pipeline-Schritt 7 (Sensor-Anteil, DIS-77). Belegt den bisher leeren Platzhalter
// zwischen Schritt 6 (Nachrichtenqueue) und Schritt 8 (Siegcheck) — die Pipeline
// importiert AUSSCHLIESSLICH diese Implementierung (kein paralleler Pfad).
//
// Baut die LOKALE Sensor-Wahrheit jeder beobachtenden Einheit (Echtzeit, sim-intern)
// — die unterste der drei Ebenen aus DIS-A-41 (§Drei Ebenen), strikt getrennt vom
// (verzögerten) Player-Intel. Pro Tick prüft jede sensorfähige Einheit (Station,
// miningDrone, combatShip) den Radius gegen alle anderen Entities und aktualisiert
// ihre Kontaktliste mit den drei Übergängen:
//   - NEU       : Entität erstmals im Radius           → contacts.set + firstTick
//   - BESTEHEND : weiter im Radius                      → lastTick = w.tick
//   - VERLOREN  : war Kontakt, jetzt nicht mehr im Radius → aus contacts entfernt,
//                 für DIESEN Tick in `sensors.lost` gesammelt
// Diese Übergänge sind das Trigger-Futter für die Report-Erzeugung (B2/DIS-78);
// HIER wird nichts gemeldet/in die Queue eingespielt.
//
// Determinismus (verbindlich, .claude/rules/typescript-sim.md):
//   - Iteration NACH Entity-ID (Beobachter wie Kandidaten aufsteigend sortiert),
//     unabhängig von der Map-Insertion-Order.
//   - kein Math.random / kein PRNG; Radius-Vergleich über quadrierte Distanzen
//     (kein sqrt) gegen den quadrierten Radius — reine, reproduzierbare Arithmetik.

import { STATS } from '../config.js';
import type {
  Entity,
  EntityId,
  LocalSensorState,
  SensorContact,
  Vec2,
  WorldState,
} from '../types.js';

/** Quadrierte Distanz zwischen zwei Punkten (kein sqrt für Reichweitenvergleiche). */
function distSq(a: Vec2, b: Vec2): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return dx * dx + dy * dy;
}

/** Eine Entity-Variante mit eigenem lokalem Sensor (Station/Drohne/Scout/Schiff). */
type SensorCapable = Extract<
  Entity,
  { kind: 'station' | 'miningDrone' | 'combatShip' | 'scoutDrone' }
>;

/** true, wenn die Entity einen eigenen lokalen Sensor besitzt (Schiff/Drohne/Scout/Station). */
function isSensorCapable(e: Entity): e is SensorCapable {
  return (
    e.kind === 'station' ||
    e.kind === 'miningDrone' ||
    e.kind === 'combatShip' ||
    e.kind === 'scoutDrone'
  );
}

/**
 * Effektiver Sensor-Radius einer beobachtenden Einheit. Schiff/Drohne/Scout tragen
 * `sensorRadius` als Pflichtfeld; bei der Station ist es optional → Fallback auf
 * `STATS.station.sensorRadius` (kein Bruch bestehender Konstruktionsstellen). Der
 * Scout trägt den GRÖSSEREN Radius (DIS-90) und sieht damit mehr Kontakte.
 */
function sensorRadiusOf(e: SensorCapable): number {
  if (e.kind === 'station') return e.sensorRadius ?? STATS.station.sensorRadius;
  return e.sensorRadius;
}

/** Lazy-Initialisierung des lokalen Sensor-States (Optional-Feld der Entity). */
function ensureSensors(e: SensorCapable): LocalSensorState {
  if (!e.sensors) {
    e.sensors = { contacts: new Map<EntityId, SensorContact>(), lost: [] };
  }
  return e.sensors;
}

/**
 * Schritt 7 der Pipeline (Sensor-Anteil): aktualisiert die lokale Kontaktliste
 * jeder sensorfähigen Einheit deterministisch.
 */
export function sensorSystem(w: WorldState): void {
  // Stabile, ID-sortierte Schnappschüsse — die Kontaktmenge hängt NICHT von der
  // Map-Insertion-Order ab. `entities` wird hier nicht mutiert.
  const all: Entity[] = Array.from(w.entities.values()).sort((a, b) => a.id - b.id);
  const observers = all.filter(isSensorCapable);

  for (const observer of observers) {
    const sensors = ensureSensors(observer);
    const radiusSq = sensorRadiusOf(observer) ** 2;

    // In diesem Tick im Radius gesehen — für die VERLOREN-Erkennung.
    const seenThisTick = new Set<EntityId>();

    for (const other of all) {
      if (other.id === observer.id) continue;
      if (distSq(observer.pos, other.pos) > radiusSq) continue;
      seenThisTick.add(other.id);

      const existing = sensors.contacts.get(other.id);
      if (existing) {
        // BESTEHEND: weiter in Sicht → Sichtungs-Tick aktualisieren.
        existing.lastTick = w.tick;
      } else {
        // NEU: erstmals im Radius.
        sensors.contacts.set(other.id, {
          id: other.id,
          firstTick: w.tick,
          lastTick: w.tick,
        });
      }
    }

    // VERLOREN: bisherige Kontakte, die diesen Tick nicht (mehr) im Radius lagen.
    // `lost` pro Tick frisch befüllen (transient, ID-sortiert für Determinismus).
    sensors.lost = [];
    const lostIds: EntityId[] = [];
    for (const id of sensors.contacts.keys()) {
      if (!seenThisTick.has(id)) lostIds.push(id);
    }
    lostIds.sort((a, b) => a - b);
    for (const id of lostIds) {
      const contact = sensors.contacts.get(id);
      if (contact) {
        sensors.lost.push(contact);
        sensors.contacts.delete(id);
      }
    }
  }
}
