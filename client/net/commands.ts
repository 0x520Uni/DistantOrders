// client/net/commands.ts
// Clientseitige Command-Payload-Builder + lokale Spieler-Identität + der read-only
// `window.__matchState`-Test-Hook-Typ (DIS-68).
//
// WICHTIG (CLAUDE.md / ADR-016): `client/` importiert NIE `server/sim`. Die hier gebauten
// Payloads sind STRUKTURELL deckungsgleich zur `Command`-Union aus `server/sim/commands.ts`
// (Felder: type, player, entity, to, sendTick, version, station, unit) — als clientseitige
// Strukturtypen gespiegelt, nicht importiert. Wird der Server-Vertrag geändert, MUSS diese
// Spiegelung nachgezogen werden.
//
// Reine, DOM-/Pixi-/Colyseus-freie Funktionen: damit die exakte Payload-Form headless (Node-
// Vitest, client/command.spec.ts) verifizierbar ist. KEINE Sim-Berechnung — nur Serialisierung.

import type { MatchStateSnapshot, IntelView } from '../view/intelView.js';

/** 2D-Zielpunkt eines Move-Commands (deckungsgleich zur Sim-`Vec2`). */
export interface ClientVec2 {
  x: number;
  y: number;
}

/** Baubare Einheitentypen (deckungsgleich zur Sim-`Command`-Union `build.unit`). */
export type BuildableUnit = 'miningDrone' | 'combatShip';

/**
 * Clientseitige Spiegelung der Sim-`Command`-Union (server/sim/commands.ts). Exakt diese Form
 * wird über `room.send('command', …)` ans Schema gesendet; der Server validiert zusätzlich
 * (ingestCommand, DIS-64) und sortiert per LWW veraltete Versionen aus.
 */
export type ClientCommand =
  | {
      type: 'move';
      player: number;
      entity: number;
      to: ClientVec2;
      sendTick: number;
      version: number;
    }
  | {
      type: 'build';
      player: number;
      station: number;
      unit: BuildableUnit;
      sendTick: number;
      version: number;
    };

/**
 * Baut einen `move`-Command in EXAKT der Vertragsform
 * `{ type:'move', player, entity, to, sendTick, version }`. Reine Serialisierung — keine Sim.
 */
export function buildMoveCommand(args: {
  player: number;
  entity: number;
  to: ClientVec2;
  sendTick: number;
  version: number;
}): ClientCommand {
  return {
    type: 'move',
    player: args.player,
    entity: args.entity,
    to: { x: args.to.x, y: args.to.y },
    sendTick: args.sendTick,
    version: args.version,
  };
}

/**
 * Baut einen `build`-Command in EXAKT der Vertragsform
 * `{ type:'build', player, station, unit, sendTick, version }`. Reine Serialisierung — keine Sim.
 */
export function buildBuildCommand(args: {
  player: number;
  station: number;
  unit: BuildableUnit;
  sendTick: number;
  version: number;
}): ClientCommand {
  return {
    type: 'build',
    player: args.player,
    station: args.station,
    unit: args.unit,
    sendTick: args.sendTick,
    version: args.version,
  };
}

/**
 * Leitet den `owner`/PlayerId des LOKALEN Spielers aus den ZWEI Netz-Strömen ab — ohne
 * Server-Erweiterung und ohne Sim-Berechnung.
 *
 * Grundlage (DIS-64): Das geteilte Schema (`shared`) trägt ALLE Stationen (eigene + fremde) mit
 * `owner`; der per-Spieler-Intel-Seitenkanal (`intel`) trägt NUR FREMDE Einheiten (inkl. fremder
 * Stationen). Die lokale Station ist also genau die Schema-Station, deren `id` NICHT im
 * Intel-Strom auftaucht. Ihr `owner` ist der lokale Spieler.
 *
 * @returns die lokale PlayerId oder `null`, solange sie (noch) nicht eindeutig ableitbar ist.
 */
export function deriveLocalOwner(
  shared: MatchStateSnapshot | null,
  intel: IntelView | null,
): number | null {
  if (shared === null) return null;
  const foreignIds = new Set<number>();
  if (intel !== null) {
    for (const e of intel.entities) foreignIds.add(e.id);
  }
  for (const e of shared.entities) {
    if (e.kind !== 'station') continue;
    if (e.owner < 0) continue; // neutral (sollte für Stationen nie sein)
    if (foreignIds.has(e.id)) continue; // fremde Station → nicht lokal
    return e.owner; // Station, die NICHT als fremd gemeldet wurde → lokal
  }
  return null;
}

/**
 * Read-only Beobachtungs-Spiegel für E2E-Tests (DIS-68/DIS-69). KEINE Steuerlogik läuft hier
 * hindurch — der Client schreibt nur, der Test liest. Wird bei jedem State-Change aktualisiert.
 */
export interface MatchStateMirror {
  tick: number;
  /** Anzahl Entities je `kind` (geteilt + per-Spieler-Intel, dedupliziert nach id). */
  entityCountsByKind: Record<string, number>;
  /** Lager-Eisen je Stations-Entity-Id (aus der geteilten Wahrheit). */
  store: Record<number, number>;
  /** Sieger-Team oder `null`, solange das Match läuft. */
  winner: number | null;
  /** Eigene Kampfschiffe mit Welt-Position — für E2E-Navigation (leeres Array wenn keine). */
  ownShips: Array<{ id: number; x: number; y: number }>;
}

declare global {
  // eslint-disable-next-line no-var
  var __matchState: MatchStateMirror | undefined;
}

/**
 * Berechnet den read-only Spiegel aus den beiden zuletzt empfangenen Strömen. Reine Funktion
 * (kein DOM) — testbar; das Setzen von `window.__matchState` macht die Netz-Schicht.
 */
export function buildMatchStateMirror(
  shared: MatchStateSnapshot | null,
  intel: IntelView | null,
): MatchStateMirror {
  const counts: Record<string, number> = {};
  const store: Record<number, number> = {};
  const seen = new Set<number>();
  if (shared !== null) {
    for (const e of shared.entities) {
      seen.add(e.id);
      counts[e.kind] = (counts[e.kind] ?? 0) + 1;
      if (e.kind === 'station') store[e.id] = e.ironStore;
    }
  }
  if (intel !== null) {
    for (const e of intel.entities) {
      if (seen.has(e.id)) continue; // geteilte Wahrheit gewinnt (DIS-70-Merge-Regel)
      seen.add(e.id);
      counts[e.kind] = (counts[e.kind] ?? 0) + 1;
    }
  }
  return {
    tick: shared?.tick ?? 0,
    entityCountsByKind: counts,
    store,
    winner: shared !== null && shared.winner >= 0 ? shared.winner : null,
    ownShips: [],
  };
}
