// server/room/MatchRoom.ts
// Leere MatchRoom-Hülle (ADR-016): fester Room-Name "match", Auto-Join in 2 Slots,
// 60-Hz-Tick-Loop-Hülle. Noch KEINE Sim-Logik/Projektion — die kommt in T11/T12.
//
// server/room/ darf server/sim importieren, aber kein Pixi/DOM.

import { Room, type Client } from 'colyseus';
import { TICK_RATE } from '../sim/config.js';
import { drainCommandFailures, type CommandFailure } from '../sim/commands.js';
import { runTick } from '../sim/pipeline.js';
import { createWorld } from '../sim/world.js';
import { generateMap } from '../sim/mapgen.js';
import type { WorldState } from '../sim/types.js';
import {
  createSeedSequence,
  nextSeed,
  resetMatchModuleState,
  resetWorldInPlace,
  type MatchSeedSequence,
} from './matchReset.js';
import { MatchState } from './schema.js';
import { projectIntelForPerspective, projectToSchema, type Perspective } from './projection.js';
import type { Command } from '../sim/commands.js';

/** Fester Room-Name, auf den der Client mit joinOrCreate("match") verbindet (ADR-016). */
export const MATCH_ROOM_NAME = 'match';

/** Anzahl Spieler-Slots im MVP (1 Station pro Spieler, 2 Spieler). */
const MAX_PLAYER_SLOTS = 2;

/**
 * Spieler-Aufstellung des MVP: Slot-Index → { id (owner/PlayerId), team }. Slot 0 → Spieler 1
 * (Team 1), Slot 1 → Spieler 2 (Team 2) — deckungsgleich mit dem mapgen-Fallback (DIS-58) und
 * dem Team-Siegcheck (DIS-63). Deterministisch, kein PRNG.
 */
const SLOT_PLAYERS: { id: number; team: number }[] = [
  { id: 1, team: 1 },
  { id: 2, team: 2 },
];

/** PlayerId (Sim-`owner`) eines Slots; null bei ungültigem Slot. */
export function playerIdForSlot(slot: number): number | null {
  return SLOT_PLAYERS[slot]?.id ?? null;
}

/**
 * Default-Render-Perspektive eines Slots: der EIGENE, verzögerte Spieler-Intel-Strom
 * (Anti-Cheat-Sicht). Im Normalbetrieb sendet der Server jedem Slot genau diese Sicht;
 * das Dev-Overlay (DIS-73) darf sie pro Client überschreiben (Dev-Pfad). null bei
 * ungültigem Slot.
 */
export function defaultPerspectiveForSlot(slot: number): Perspective | null {
  const playerId = playerIdForSlot(slot);
  if (playerId === null) return null;
  return { mode: 'player', playerId };
}

/**
 * Übersetzt eine vom Dev-Overlay (DIS-73, `client/view/perspective.ts`) gesendete
 * Perspektivwahl in die server-seitige `Perspective`. Das Overlay adressiert Spieler über
 * einen **0-basierten Spieler-Index** (`playerId 0` = Spieler 1 = Slot 0), während die Sim
 * mit der `owner`-PlayerId arbeitet (Slot 0 → 1). Diese Funktion mappt den Index über
 * `playerIdForSlot` auf die Sim-PlayerId; ein unbekannter/ungültiger Index ergibt null
 * (Wahl wird verworfen, der Slot behält seine bisherige Perspektive).
 *
 * Reine, colyseus-freie Validierung — headless testbar.
 */
export function perspectiveFromDevMessage(message: unknown): Perspective | null {
  if (typeof message !== 'object' || message === null) return null;
  const m = message as { mode?: unknown; playerId?: unknown };
  if (m.mode === 'observer') return { mode: 'observer' };
  if (m.mode === 'player') {
    if (typeof m.playerId !== 'number' || !Number.isInteger(m.playerId)) return null;
    // Dev-Overlay-`playerId` ist ein 0-basierter Slot-Index → Sim-PlayerId.
    const simPlayerId = playerIdForSlot(m.playerId);
    if (simPlayerId === null) return null;
    return { mode: 'player', playerId: simPlayerId };
  }
  return null;
}

/**
 * Validiert + übernimmt einen über das Netz empfangenen Command in die Sim-Befehlsqueue.
 * Reine, headless-testbare Funktion (kein Colyseus): prüft, dass das Ziel-Entity dem Slot des
 * Absenders gehört (anti-spoof) und dass `command.player` zum Slot passt; pusht bei Erfolg in
 * `world.commands` (Pipeline-Schritt 1 zieht ihn im nächsten Tick). Gibt true bei Annahme,
 * false bei Ablehnung zurück.
 *
 * Ziel-Entity: `move` → `entity`, `build` → `station`, `switchStation` → `to` (Zielstation).
 * Die Entity muss existieren UND demselben `owner` wie der Slot gehören. Der LWW-Guard
 * (commands.ts) sortiert veraltete Versionen aus — hier nur die Besitz-/Slot-Prüfung.
 */
export function ingestCommand(world: WorldState, slot: number, command: Command): boolean {
  const playerId = playerIdForSlot(slot);
  if (playerId === null) return false;
  // command.player muss zum Slot passen (kein Befehl im Namen eines anderen Spielers).
  if (command.player !== playerId) return false;
  const targetId =
    command.type === 'move'
      ? command.entity
      : command.type === 'switchStation'
        ? command.to
        : command.station;
  const target = world.entities.get(targetId);
  if (!target) return false;
  // Nur Entities mit owner sind befehlbar; Asteroiden haben keinen owner.
  if (!('owner' in target)) return false;
  if (target.owner !== playerId) return false;
  world.commands.push(command);
  return true;
}

/**
 * Wire-Form der Befehls-Fehler-Quittung, die der Server über `client.send('ack', …)`
 * an den befehlenden Client schickt (E2/DIS-85). Bewusst `kind:'nack'` — der Server
 * sendet AUSSCHLIESSLICH Fehlschläge (Acks sind still). Deckungsgleich zur
 * client-seitigen `AckMessage` (AckToast.vue); reflektierte Feldnamen sind Vertrag.
 */
export interface AckFailureMessage {
  kind: 'nack';
  target: number;
  atNode: number;
}

/** Übersetzt ein `CommandFailure` in die Wire-Form für den Client. Reiner, colyseus-freier Wert. */
export function failureMessage(failure: CommandFailure): AckFailureMessage {
  return { kind: 'nack', target: failure.target, atNode: failure.atNode };
}

/**
 * Basis-Seed des Rooms. Deterministisch (KEIN `Date.now()`/`Math.random()`), damit
 * die Reset-Seed-Folge reproduzierbar bleibt (ADR-015 D, Replay). Per Konvention
 * konstant; Override für Tests/Match-Setup über `onCreate`-Options möglich.
 */
const DEFAULT_BASE_SEED = 1;

/** Ticks zwischen Sieg-Erkennung und Match-Reset (3 s @ 60 Hz). Gibt Clients Zeit, den Winner zu lesen. */
const RESET_DELAY_TICKS = 3 * TICK_RATE;

/**
 * Leere Match-Room-Hülle. Belegt beim Join den nächsten freien Slot (0/1), lehnt einen
 * dritten Join ab und hält einen 60-Hz-Tick-Loop bereit (Callback vorerst Stub).
 */
export class MatchRoom extends Room<MatchState> {
  override maxClients = MAX_PLAYER_SLOTS;

  /** Belegte Slots: Index 0/1 → sessionId oder null (frei). */
  private readonly slots: (string | null)[] = new Array(MAX_PLAYER_SLOTS).fill(null);

  /**
   * Gewählte Render-Perspektive je Slot (Dev-Overlay, DIS-73). null = Default-Sicht des
   * Slots (eigener verzögerter Intel-Strom). Vom `dev:perspective`-Message-Handler gesetzt;
   * `sendIntel`/der Join-Snapshot lesen sie.
   */
  private readonly perspectives: (Perspective | null)[] = new Array(MAX_PLAYER_SLOTS).fill(null);

  /** Deterministische Reset-Seed-Folge des Rooms (baseSeed + matchIndex). */
  private seq!: MatchSeedSequence;

  /** Server-autoritativer Sim-Weltzustand (headless). Projektion → MatchState folgt DIS-64. */
  private world!: WorldState;

  /** Countdown-Ticks bis zum Match-Reset nach einem Sieg (null = kein Sieg ausstehend). */
  private resetCountdown: number | null = null;

  override onCreate(options: unknown): void {
    this.setState(new MatchState());

    // Deterministischer Basis-Seed: aus Options übernommen, sonst Default — nie
    // aus Date.now()/Math.random (Replay-Reproduzierbarkeit, ADR-015 D).
    const baseSeed =
      typeof (options as { baseSeed?: unknown })?.baseSeed === 'number'
        ? ((options as { baseSeed: number }).baseSeed >>> 0)
        : DEFAULT_BASE_SEED;
    this.seq = createSeedSequence(baseSeed);

    // Erstes Match: ersten deterministischen Seed der Folge ziehen, Welt erzeugen.
    // Spieler-Aufstellung VOR generateMap setzen, damit Spawns/Owner/Teams (DIS-58) und der
    // Team-Siegcheck (DIS-63) dieselbe Slot→Owner-Zuordnung wie die Projektion nutzen.
    this.world = createWorld(nextSeed(this.seq));
    this.world.players = SLOT_PLAYERS.map((p) => ({ id: p.id, team: p.team }));
    generateMap(this.world);

    // Erste Projektion der frisch generierten Welt ins Schema (vor dem ersten Tick).
    projectToSchema(this.world, this.state);

    // command-Eingang (DIS-64): validieren (gehört die Ziel-Entity dem Slot des Absenders?)
    // und in die Sim-Befehlsqueue pushen. Pipeline-Schritt 1 (applyCommands) zieht ihn im
    // nächsten Tick. Ungültige Commands werden still verworfen.
    this.onMessage('command', (client: Client, message: Command) => {
      const slot = this.slots.indexOf(client.sessionId);
      if (slot === -1) return;
      ingestCommand(this.world, slot, message);
    });

    // Dev-Perspektivwahl (DIS-73 Dev-Overlay → D1 Seitenkanal): ein Client darf seinen
    // gerenderten Intel-Strom umschalten (andere Spieler-Sicht / Observer). NUR ein
    // Dev-Pfad — der Normalbetrieb sendet jedem Slot seine eigene verzögerte Sicht. Eine
    // ungültige Wahl wird verworfen (Slot behält die bisherige Perspektive). Nach dem
    // Umschalten sofort einen vollen Snapshot der NEUEN Perspektive senden, damit der
    // Client nicht bis zum nächsten Tick auf das geänderte Bild warten muss.
    this.onMessage('dev:perspective', (client: Client, message: unknown) => {
      const slot = this.slots.indexOf(client.sessionId);
      if (slot === -1) return;
      const perspective = perspectiveFromDevMessage(message);
      if (perspective === null) return;
      this.perspectives[slot] = perspective;
      this.sendIntelToSlot(slot);
    });

    // 60-Hz-Tick-Loop (ADR-015 / DIS-64, Entscheidung 2: genau ein Broadcast/Intel-Send pro
    // Sim-Tick — keine separate Patch-Rate): Tick fahren → Sieg-/Reset-Hook → geteilte Wahrheit
    // ins Schema projizieren → jedem belegten Slot seine per-Spieler-Intel-Sicht über den
    // Seitenkanal senden (Entscheidung 1: client.send('intel', …), keine per-Client-Schema-View).
    this.setSimulationInterval((_deltaTime) => {
      runTick(this.world);
      // Projektion VOR maybeReset: Client sieht den Sieger mindestens einen Tick bevor
      // der Reset erfolgt. maybeReset wartet zusätzlich 3 s (RESET_DELAY_TICKS), damit
      // Phase 5 des E2E-Tests den Winner-State zuverlässig lesen kann.
      projectToSchema(this.world, this.state);
      this.sendIntel();
      // Befehls-Fehler-Quittungen dieses Ticks (E2/DIS-85): NUR Nack/Verlust an
      // den befehlenden Client weiterreichen (Acks sind still — der Sim-Pfad
      // sammelt sie gar nicht erst). Dezente Warnung NUR bei Fehlschlag.
      this.sendCommandFailures();
      this.maybeReset();
    }, 1000 / TICK_RATE);

    console.log(`[MatchRoom] created "${MATCH_ROOM_NAME}" — ${TICK_RATE} Hz tick, ${MAX_PLAYER_SLOTS} slots, baseSeed ${baseSeed}`);
  }

  /**
   * Sieg-/Reset-Hook: feuert, sobald `world.winner != null`. Wartet RESET_DELAY_TICKS
   * (3 s bei 60 Hz), damit der Sieger-State mindestens einen vollständigen Projektion+Broadcast-
   * Zyklus erhält, bevor das Match neu gestartet wird. Startet das Match IN PLACE neu —
   * kein Room-Dispose, gleiche Clients bleiben verbunden. Zieht den NÄCHSTEN deterministischen
   * Seed der Folge, leert Entities und behält die belegten Spieler-Slots (`world.players`).
   * Der LWW-Command-Guard wird zurückgesetzt (nicht Teil des serialisierten WorldState).
   */
  private maybeReset(): void {
    if (this.world.winner === null) {
      this.resetCountdown = null;
      return;
    }
    if (this.resetCountdown === null) {
      this.resetCountdown = RESET_DELAY_TICKS;
    }
    this.resetCountdown--;
    if (this.resetCountdown > 0) return;
    const winner = this.world.winner;
    const seed = nextSeed(this.seq);
    resetWorldInPlace(this.world, seed);
    // Modul-internes Sim-State (Command-LWW-Guard, Player-Intel-Store, hp-Tracking) zentral
    // mit zurücksetzen (F-012) — EINE Stelle, damit kein Singleton vergessen wird (zuvor blieb
    // `lastSeenHp` über Matches hängen).
    resetMatchModuleState();
    this.resetCountdown = null;
    console.log(`[MatchRoom] match won by team ${winner} → reset in place (seed ${seed}, slots kept)`);
  }

  /**
   * Sendet jedem belegten Spieler-Slot seinen Intel-Patch über den Seitenkanal
   * (`client.send('intel', …)`, DIS-64 Entscheidung 1). Pro Tick genau ein Send je Slot
   * (Entscheidung 2). Jeder Slot bekommt die für SEINE Perspektive projizierte Sicht —
   * Anti-Cheat: im Default die eigene verzögerte Spieler-Sicht, nie fremder, noch nicht
   * angekommener Intel. Phase 2 tauscht NUR den `projectIntel`-Körper — dieser Hook bleibt.
   */
  private sendIntel(): void {
    for (let slot = 0; slot < this.slots.length; slot++) {
      this.sendIntelToSlot(slot);
    }
  }

  /**
   * Reicht die in diesem Tick zugestellten Befehls-Fehlersignale (Nack/Verlust,
   * E2/DIS-85) an den jeweils befehlenden Client weiter. Der Sim-Pfad sammelt
   * AUSSCHLIESSLICH Nacks (`drainCommandFailures`) — erfolgreiche Acks erzeugen
   * KEIN Signal (stille Erfolge, DIS-A-12/DIS-A-36 §Ack/Nack). Jedes Signal geht
   * über den Seitenkanal `client.send('ack', …)` NUR an den Client des betroffenen
   * Spieler-Slots; der Client zeigt daraufhin eine dezente Warnung. No-op, wenn
   * der Spieler aktuell keinen verbundenen Slot hat.
   */
  private sendCommandFailures(): void {
    const failures = drainCommandFailures();
    if (failures.length === 0) return;
    for (const failure of failures) {
      const client = this.clientForPlayer(failure.player);
      if (client === undefined) continue;
      // Payload-Form ist Vertrag mit AckToast.vue (Client): { kind:'nack', … }.
      client.send('ack', failureMessage(failure));
    }
  }

  /** Verbundener Client eines Sim-Spielers (Owner-Id) oder undefined, wenn kein belegter Slot. */
  private clientForPlayer(player: number): Client | undefined {
    for (let slot = 0; slot < this.slots.length; slot++) {
      const sessionId = this.slots[slot];
      if (sessionId === null) continue;
      if (playerIdForSlot(slot) !== player) continue;
      return this.clients.find((c) => c.sessionId === sessionId);
    }
    return undefined;
  }

  /**
   * Sendet einem einzelnen Slot seinen vollen Intel-Snapshot über den Seitenkanal. No-op,
   * wenn der Slot frei oder der Client nicht (mehr) verbunden ist. Wählt die Perspektive:
   * die explizit gesetzte Dev-Wahl (`perspectives[slot]`, DIS-73) oder andernfalls den
   * Slot-Default (eigener verzögerter Intel-Strom). Dieselbe Routine bedient Tick-Send,
   * Dev-Umschalten und Reconnect-Snapshot (kein paralleler Sendepfad).
   */
  private sendIntelToSlot(slot: number): void {
    const sessionId = this.slots[slot];
    if (sessionId === null) return;
    const perspective = this.perspectives[slot] ?? defaultPerspectiveForSlot(slot);
    if (perspective === null) return;
    const client = this.clients.find((c) => c.sessionId === sessionId);
    if (client === undefined) return;
    client.send('intel', projectIntelForPerspective(this.world, perspective));
  }

  override onJoin(client: Client, _options?: unknown): void {
    const slot = this.slots.indexOf(null);
    if (slot === -1) {
      // Sollte dank maxClients nicht passieren; defensiver Reject.
      throw new Error('MatchRoom full: no free player slot');
    }
    this.slots[slot] = client.sessionId;
    // Neuer/wiederverbundener Client startet auf seiner Default-Perspektive (eigener
    // verzögerter Intel-Strom). Eine zuvor in diesem Slot gewählte Dev-Perspektive gilt
    // nicht für eine neue Session.
    this.perspectives[slot] = null;
    // Reconnect/Join = voller Intel-State-Snapshot SOFORT (DIS-A-41 §Determinismus &
    // Transport: „Reconnect = Server schickt vollen State-Snapshot"), damit der Client
    // nicht bis zum nächsten Tick-Send blind ist. Das geteilte Schema synchronisiert
    // Colyseus selbst beim Join.
    this.sendIntelToSlot(slot);
    console.log(`[MatchRoom] join: slot ${slot} ← ${client.sessionId}`);
  }

  override onLeave(client: Client, _consented?: boolean): void {
    const slot = this.slots.indexOf(client.sessionId);
    if (slot !== -1) {
      this.slots[slot] = null;
      this.perspectives[slot] = null;
      console.log(`[MatchRoom] leave: slot ${slot} freed (${client.sessionId})`);
    }
  }
}
