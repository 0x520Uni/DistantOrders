// server/sim/systems/victory.ts
// Pipeline-Schritt 8: Siegcheck (DIS-63). Ersetzt den DIS-57 No-op-Stub
// `victorySystem` (aus `pipeline.ts` herausgezogen und dort importiert — KEIN
// paralleler Pfad, Schritt-8-Position unverändert: letzter Schritt, NACH Kampf
// (Schritt 4) und Wirtschaft (Schritt 5)).
//
// Siegbedingung (DIS-A-10): zählt **Teams** mit mindestens einer lebenden
// `station` — über das `team`-Feld, NICHT über `owner`/Spieler-Slot. Bleibt genau
// EIN Team mit Station übrig UND gab es ≥1 Konkurrent (≥2 Teams hatten je eine
// Station), dann gewinnt dieses Team (`w.winner = <teamId>`). Solange ≥2 Teams
// Stationen haben, bleibt `w.winner = null`. Damit ist die Team-Semantik gesperrt:
// zwei Stationen DESSELBEN Teams (anderer Spieler) sind noch kein Sieg.
//
// Headless/deterministisch: Map in Insertion-Order iteriert, kein `Math.random`.
// Reflektierte Namen (`winner`, `team`, `kind:'station'`) NICHT umbenennen.

import type { Station, WorldState } from '../types.js';

/**
 * Pipeline-Schritt 8: setzt `w.winner` auf das letzte Team mit lebender Station.
 *
 * - Ein Sieg setzt voraus, dass es einen Wettbewerb gab: mindestens ZWEI Teams
 *   mussten je eine Station besitzen. Sobald nur noch ein einziges Team Stationen
 *   hält, gewinnt es.
 * - Idempotent bei bereits gesetztem `winner`: wir überschreiben einen
 *   gesetzten Sieger nicht (der Match-Reset im Room setzt `winner` zurück).
 */
export function victorySystem(w: WorldState): void {
  if (w.winner !== null) return;

  // Teams mit mindestens einer lebenden Station sammeln (Insertion-Order).
  const teamsWithStation = new Set<number>();
  for (const e of w.entities.values()) {
    if (e.kind === 'station') {
      teamsWithStation.add((e as Station).team);
    }
  }

  // Solange ≥2 Teams Stationen haben, ist der Match offen → kein Sieger.
  // Auch 0 Teams (alle Stationen weg) ist kein Sieg.
  if (teamsWithStation.size !== 1) return;

  // Genau ein Team hat noch Stationen. Ein Sieg setzt voraus, dass es einen
  // Wettbewerb gab — andernfalls würde ein Solo-/Sandbox-Setup sofort „gewinnen".
  // Die Match-Aufstellung lebt in `w.players` (Team-Zuordnung der Slots, von
  // Room/Mapgen befüllt): bei <2 bekannten Teams gab es keinen Konkurrenten.
  const knownTeams = new Set<number>();
  for (const p of w.players) knownTeams.add(p.team);
  if (knownTeams.size < 2) return;

  // Genau ein Team mit Station + es gab ≥2 konkurrierende Teams ⇒ Sieg.
  const [winner] = teamsWithStation;
  w.winner = winner!;
}
