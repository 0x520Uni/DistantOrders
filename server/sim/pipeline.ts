// server/sim/pipeline.ts
// Feste 8-Schritt-Tick-Pipeline (ADR-015 C). `runTick` führt die Systeme in
// EXAKTER Reihenfolge aus und erhöht danach `w.tick`. Schritt 1 ist der
// Command-Intake (commands.ts); die übrigen Systeme sind hier zunächst No-op-
// Stubs und werden in T7–T11 (DIS-58..63) real implementiert — KEINE parallelen
// Pfade schaffen.
//
// Die Systeme werden über das `systems`-Registry-Objekt aufgerufen, damit Tests
// die Aufrufreihenfolge über Spies/Recorder verifizieren können. Reihenfolge der
// 8 Schritte NICHT ändern; `w.tick++` bleibt am Ende.

import type { WorldState } from './types.js';
import { applyCommands } from './commands.js';
// Schritt 3 (Bewegung) ist real implementiert (DIS-59) und wird hier importiert —
// KEIN paralleler Pfad; die Pipeline ruft ausschließlich diese Implementierung.
import { movementSystem } from './systems/movement.js';
// Schritt 4 (Kampf) ist real implementiert (DIS-61) und wird hier importiert —
// KEIN paralleler Pfad; die Pipeline ruft ausschließlich diese Implementierung.
// Ersetzt den DIS-57 No-op-Stub.
import { combatSystem } from './systems/combat.js';
// Schritt 5 (Wirtschaft/Mining) ist real implementiert (DIS-60) und wird hier
// importiert — KEIN paralleler Pfad; die Pipeline ruft ausschließlich diese
// Implementierung. Ersetzt den DIS-57 No-op-Stub.
import { economySystem } from './systems/economy.js';
// Schritt 8 (Siegcheck) ist real implementiert (DIS-63) und wird hier importiert —
// KEIN paralleler Pfad; die Pipeline ruft ausschließlich diese Implementierung.
// Ersetzt den DIS-57 No-op-Stub. Bleibt der LETZTE Schritt (Reihenfolge unverändert).
import { victorySystem } from './systems/victory.js';
// Schritt 6 (Nachrichtenqueue) ist real implementiert (DIS-75) und wird hier
// importiert — KEIN paralleler Pfad; die Pipeline ruft ausschließlich diese
// Implementierung (on-demand Dijkstra + Onward-Routing der gehopten Nachrichten,
// DIS-A-36 §Routing). Ersetzt den DIS-57 No-op-Stub.
import { messageQueueSystem } from './comms/routing.js';
// Schritt 7 (Sensoren — Sensor-Anteil) ist real implementiert (DIS-77) und wird
// hier importiert — KEIN paralleler Pfad. Belegt den bisher leeren Platzhalter
// ZWISCHEN Schritt 6 und Schritt 8 (lokale Sensor-Wahrheit, DIS-A-41). Die
// Report-Erzeugung (B2) bleibt davon getrennt.
import { sensorSystem } from './systems/sensors.js';
// Schritt 7 (Report-Anteil) ist real implementiert (DIS-78/B2) und läuft im SELBEN
// Schritt 7 NACH dem Sensor-Update — definierte Reihenfolge sensors→reports, KEIN
// neuer Pipeline-Schritt (die 8-Schritt-Reihenfolge bleibt unverändert). Erzeugt aus
// den Sensor-Übergängen Reports und speist sie mit Netz-Latenz ein (DIS-A-41).
import { reportSystem } from './systems/reports.js';
// Stationswechsel-Wartung (G1/DIS-87): initialisiert deterministisch den
// per-Spieler Switch-Zustand. Die eigentliche Aktivierung ist event-getrieben
// über die Nachrichten-Ankunft im Command-Intake (Schritt 1) — KEIN paralleler
// Pfad; dieser Schritt vollzieht selbst keine Wechsel.
import { stationSwitchSystem } from './systems/stationSwitch.js';
// Schritt 2 (Einheiten/Orders) trägt jetzt das autonome Scout-Verhalten (DIS-90/H1):
// `scoutSystem` treibt die regelbasierten Drohnen (Perimeter-Patrouille). KEIN
// paralleler Pfad — die Pipeline ruft im Schritt-2-Hook ausschließlich diese
// Implementierung. Bewegt nur Scouts; Sensor-/Report-Einspeisung bleibt Schritt 7.
import { scoutSystem } from './systems/scout.js';

/**
 * Schritt 2: Einheiten/Orders. Treibt das autonome Scout-Verhalten (DIS-90/H1)
 * über `scoutSystem`. Weitere autonome Order-/Drohnen-Logik kommt in Folgetickets
 * im selben Schritt hinzu (kein neuer Pipeline-Schritt).
 */
export function unitsAndOrders(w: WorldState): void {
  scoutSystem(w);
}

/**
 * Registry der Pipeline-Systeme. `runTick` ruft die Systeme über dieses Objekt
 * auf, sodass Tests einzelne Einträge durch Spies/Recorder ersetzen und die
 * feste Reihenfolge prüfen können — ohne `runTick` selbst zu mocken.
 */
export const systems = {
  applyCommands,
  stationSwitchSystem,
  unitsAndOrders,
  movementSystem,
  combatSystem,
  economySystem,
  messageQueueSystem,
  sensorSystem,
  victorySystem,
};

/**
 * Führt genau einen Tick aus: die feste 8-Schritt-Pipeline in EXAKTER
 * Reihenfolge, danach `w.tick++`. Schritt 7 baut ZUERST die lokale Sensor-Wahrheit
 * (`sensorSystem`, DIS-77/B1) und erzeugt danach im selben Schritt aus den
 * Sensor-Übergängen die Reports (`reportSystem`, DIS-78/B2) — definierte
 * Reihenfolge sensors→reports, KEIN neuer Pipeline-Schritt.
 */
export function runTick(w: WorldState): void {
  systems.applyCommands(w); // 1 Befehle einspielen
  systems.stationSwitchSystem(w); // Switch-Zustand warten/initialisieren (G1)
  systems.unitsAndOrders(w); // 2 Einheiten/Orders
  systems.movementSystem(w); // 3 Bewegung
  systems.combatSystem(w); // 4 Kampf
  systems.economySystem(w); // 5 Wirtschaft/Mining
  systems.messageQueueSystem(w); // 6 Nachrichtenqueue
  systems.sensorSystem(w); // 7 Sensoren (lokale Kontaktliste, B1)
  reportSystem(w); // 7 (Report-Anteil, B2): Sensor-Übergänge → Reports → Queue
  systems.victorySystem(w); // 8 Siegcheck
  w.tick++;
}
