// client/net/colyseusClient.ts
// Colyseus-Anbindung des Clients. Diese Datei kennt AUSSCHLIESSLICH Colyseus —
// kein Pixi, kein Vue, kein DOM-Rendering. Sie stellt den Auto-Join auf den festen
// Room-Namen "match" bereit und exponiert das Room-Handle + ein Join-Log.
//
// WICHTIG (CLAUDE.md / ADR-016): `client/` importiert NIE `server/sim`. Hier werden NUR
// die Colyseus-Client-Typen + die clientseitigen View-Strukturtypen (intelView.ts) verwendet —
// kein Colyseus-Schema-Runtime, kein Sim-Code. Die geteilte Schema-Form und die Intel-Payload-
// Form sind in `intelView.ts` als clientseitige Strukturtypen gespiegelt.
//
// Endpoint:
//   - Dev: Colyseus läuft als separater Prozess (Port 2567) und hängt seinen WebSocket an die
//     Server-WURZEL. colyseus.js verbindet den WS auf einem Root-Pfad, NICHT auf `/colyseus` —
//     ein Vite-WS-Proxy greift dafür nicht zuverlässig. Daher im Dev DIREKT auf den Colyseus-
//     Endpoint zeigen (`import.meta.env.VITE_COLYSEUS_URL` oder Default `http://localhost:2567`).
//   - Prod: der Client wird vom Colyseus-Prozess selbst ausgeliefert (gleicher Origin) →
//     Default-Client (`new Client()`) ohne expliziten Endpoint.

import { Client, type Room } from 'colyseus.js';
import type {
  IntelView,
  IntelViewModel,
  MatchStateSnapshot,
  SharedEntitySnapshot,
} from '../view/intelView.js';
import { perspectiveStore, type Perspective } from '../view/perspective.js';
import {
  buildMatchStateMirror,
  buildMoveCommand,
  buildBuildCommand,
  deriveLocalOwner,
  type BuildableUnit,
  type ClientCommand,
  type ClientVec2,
} from './commands.js';

/**
 * Fester Room-Name, MUSS zum Server (server/room/MatchRoom.ts: MATCH_ROOM_NAME = "match")
 * passen. NICHT ändern (Constraint des Tickets).
 */
export const MATCH_ROOM_NAME = 'match';

/**
 * Joint per Colyseus automatisch den `"match"`-Room (erstellt ihn bei Bedarf) und gibt das
 * Room-Handle zurück. Loggt den erfolgreichen Join bzw. einen Fehlschlag auf der Konsole.
 *
 * @returns das verbundene `Room`-Handle.
 * @throws den zugrunde liegenden Fehler weiter, falls der Join scheitert (z.B. Server down).
 */
export async function joinMatch(): Promise<Room> {
  // Dev → direkter Colyseus-Endpoint (Proxy umgangen); Prod → gleicher Origin wie der Client.
  const endpoint = import.meta.env.DEV
    ? (import.meta.env.VITE_COLYSEUS_URL ?? 'http://localhost:2567')
    : undefined;
  const client = endpoint !== undefined ? new Client(endpoint) : new Client();

  try {
    const room = await client.joinOrCreate(MATCH_ROOM_NAME);
    console.log(
      `[colyseus] joined room "${MATCH_ROOM_NAME}" — roomId=${room.roomId}, sessionId=${room.sessionId}`,
    );
    return room;
  } catch (err) {
    console.error(`[colyseus] failed to join room "${MATCH_ROOM_NAME}":`, err);
    throw err;
  }
}

/**
 * Struktureller Lesetyp einer geteilten Schema-Entity, wie sie der Colyseus-`MatchState` über
 * `state.entities` (MapSchema) trägt. Bewusst nur die Felder, die das View-Model liest —
 * deckungsgleich zu `SharedEntitySnapshot` (intelView.ts) / `EntitySchema` (server/room/schema.ts).
 * KEIN Import des Colyseus-Schema-Runtime (Constraint: nur Schema-Feld-TYPEN spiegeln).
 */
interface RoomMatchState {
  tick: number;
  winner: number;
  entities: { forEach(cb: (e: SharedEntitySnapshot) => void): void };
}

/**
 * Verdrahtet die ZWEI Netz-Eingänge eines verbundenen Rooms auf das View-Model — das ist die
 * gesamte Netz→View-Naht (DIS-67). Es wird NICHTS auf `VisualEntity` gemappt: beide Ströme
 * werden nur durchgereicht; das Mappen/Mergen lebt im `IntelViewModel` (DIS-70), die Phase-2-
 * Verzögerung damit allein dort/in der Projektion (DIS-64).
 *
 *  (a) geteilte Wahrheit  — `room.onStateChange` → `viewModel.applySharedState(...)`.
 *  (b) Intel-Seitenkanal  — `room.onMessage('intel', …)` → `viewModel.applyIntel(...)`.
 *
 * Der Seitenkanal-Name `'intel'` MUSS zum Server passen (MatchRoom.sendIntel:
 * `client.send('intel', projectIntel(...))`). Feinde kommen AUSSCHLIESSLICH über (b), nie aus
 * dem geteilten Schema (DIS-64-Constraint).
 */
export function bindRoomToViewModel(room: Room, viewModel: IntelViewModel): void {
  _activeRoom = room;
  // E2E Test-Hook: window.__testSendMoveToEnemy() — sendet (parameterlos) ein Move-Command zum
  // ersten eigenen Schiff Richtung Gegner-Station, ohne Canvas-Klick. Das Ziel wird intern aus der
  // Schiffsposition + Spawn-Geometrie berechnet (keine x/y-Argumente). Nur für E2E-Tests;
  // Production-Builds behalten den Hook (er ist inert, wenn kein Test ihn aufruft).
  if (typeof globalThis !== 'undefined') {
    // Spawn-Radius muss config.ts SPAWN_RADIUS (MAP.R × 0.8 = 1600) spiegeln.
    const SPAWN_RADIUS_WU = 1600;
    (globalThis as unknown as Record<string, unknown>)['__testSendMoveToEnemy'] = () => {
      const ship = matchStore.selectableUnits[0];
      if (!ship || !_activeRoom) return;
      // Gegner-Station liegt im antipodalen Punkt auf dem Spawn-Kreis (r=SPAWN_RADIUS_WU).
      // Eigenes Schiff liegt einwärts-versetzt (200 wu), daher Richtung normalisieren.
      const len = Math.hypot(ship.x, ship.y);
      if (len < 1) return;
      const enemyX = (-ship.x / len) * SPAWN_RADIUS_WU;
      const enemyY = (-ship.y / len) * SPAWN_RADIUS_WU;
      sendMoveCommand(_activeRoom, ship.id, { x: enemyX, y: enemyY });
    };
  }
  // (a) Geteilte Schema-Wahrheit: bei jeder Schema-Änderung den aktuellen Snapshot reichen.
  // `onStateChange` feuert pro Patch (ein Patch je Sim-Tick, DIS-64 Entscheidung 2).
  room.onStateChange((state) => {
    const s = state as unknown as RoomMatchState;
    const entities: SharedEntitySnapshot[] = [];
    // MapSchema.forEach → flache, vom Schema-Runtime entkoppelte Snapshot-Liste.
    s.entities.forEach((e) => {
      entities.push({
        id: e.id,
        kind: e.kind,
        x: e.x,
        y: e.y,
        owner: e.owner,
        team: e.team,
        hp: e.hp,
        ironStore: e.ironStore,
        ore: e.ore,
      });
    });
    const snapshot: MatchStateSnapshot = { tick: s.tick, winner: s.winner, entities };
    viewModel.applySharedState(snapshot);
    matchStore.applyShared(snapshot);
  });

  // (b) Per-Spieler-Intel-Seitenkanal (Fremde). Die Payload-Form ist deckungsgleich zu `IntelView`.
  room.onMessage('intel', (view: IntelView) => {
    viewModel.applyIntel(view);
    matchStore.applyIntel(view);
  });

  // (c) Dev-Overlay → Server: die im `perspectiveStore` (DIS-73) gewählte Render-Perspektive
  // an den Server durchreichen, damit dieser ÜBER DENSELBEN 'intel'-Sendepfad den passenden
  // Strom liefert (Observer = ungefilterte Real-time-Sicht, J1/DIS-93). Vorher schaltete das
  // Overlay nur den lokalen Store — der Server schickte weiter die eigene verzögerte Sicht.
  bindPerspectiveToRoom(room);
}

/**
 * Verdrahtet den client-seitigen `perspectiveStore` (DIS-73 Dev-Overlay) auf den Server: jede
 * Perspektivwahl wird als `dev:perspective`-Message an den Room gesendet, sodass der Server
 * über den `'intel'`-Seitenkanal den passenden Strom liefert (J1/DIS-93):
 *  - `player`   → die verzögerte, anti-cheat-gefilterte Sicht genau dieses Spielers,
 *  - `observer` → die ungefilterte Real-time-Beobachter-Sicht ALLER Einheiten (kein Delay).
 *
 * Die gesendete Payload ist strukturell deckungsgleich zur server-seitigen
 * `perspectiveFromDevMessage`-Erwartung (`{mode:'player', playerId:<0-basiert>} | {mode:'observer'}`).
 * Die aktuelle Wahl wird sofort einmal gesendet (initiale Synchronisation / Re-Bind nach
 * Reconnect), danach bei jeder Änderung. **Nur der Server** entscheidet anhand der Room-Rolle,
 * ob er die ungefilterte Observer-Sicht wirklich ausliefert — der Client signalisiert nur die
 * Wahl. Reine Netz-Schicht (kein Pixi/DOM); `client/` importiert NIE `server/sim`.
 */
function bindPerspectiveToRoom(room: Room): void {
  const send = (p: Perspective): void => {
    room.send('dev:perspective', p);
  };
  // Initiale Synchronisation: aktuelle Wahl sofort an den Server melden (z.B. nach Reconnect).
  send(perspectiveStore.get());
  perspectiveStore.subscribe(send);
}

// --- Client-Match-Store: Spieler-Identität, Auswahl-Datenquelle, __matchState-Hook (DIS-68) ---

/** Eine selektierbare eigene Einheit (für die Klick-Auswahl im PixiStage). */
export interface SelectableUnit {
  id: number;
  kind: string;
  owner: number;
  x: number;
  y: number;
}

/**
 * Read-only Beobachtungs-Store der zuletzt empfangenen Netz-Ströme. Hält den letzten geteilten
 * Snapshot + Intel, leitet daraus die LOKALE Spieler-Identität ab und aktualisiert bei jedem
 * State-Change den read-only `window.__matchState`-Test-Hook (DIS-68/DIS-69). KEINE Steuerlogik
 * läuft über `window.__matchState` — der Client schreibt nur, der Test liest. Die UI liest die
 * abgeleiteten Werte über die hier exponierten Getter und abonniert Änderungen via `subscribe`.
 */
export class ClientMatchStore {
  private shared: MatchStateSnapshot | null = null;
  private intel: IntelView | null = null;
  private localOwner: number | null = null;
  private readonly listeners = new Set<() => void>();

  applyShared(snapshot: MatchStateSnapshot): void {
    this.shared = snapshot;
    this.recompute();
  }

  applyIntel(view: IntelView): void {
    this.intel = view;
    this.recompute();
  }

  /** Aktueller Sim-Tick der geteilten Wahrheit (für Command-`sendTick`). */
  get tick(): number {
    return this.shared?.tick ?? 0;
  }

  /** Abgeleiteter `owner`/PlayerId des lokalen Spielers (oder null, solange unklar). */
  get owner(): number | null {
    return this.localOwner;
  }

  /** Lager-Eisen der eigenen Station (Summe über eigene Stationen) — fürs HUD. */
  get ownIron(): number {
    if (this.shared === null || this.localOwner === null) return 0;
    let iron = 0;
    for (const e of this.shared.entities) {
      if (e.kind === 'station' && e.owner === this.localOwner) iron += e.ironStore;
    }
    return iron;
  }

  /** Eigene Station-Id (erste) — Ziel von `build`-Commands. */
  get ownStationId(): number | null {
    if (this.shared === null || this.localOwner === null) return null;
    for (const e of this.shared.entities) {
      if (e.kind === 'station' && e.owner === this.localOwner) return e.id;
    }
    return null;
  }

  /**
   * Selektierbare eigene Einheiten. Nur EIGENE (owner == localOwner) und nur `combatShip`
   * (Drohnen sind NICHT direkt steuerbar, ADR-009). Eigene Kampfschiffe kommen über den
   * Intel-Seitenkanal (projectIntel schließt eigene mobile Einheiten in Phase 1 ein).
   */
  get selectableUnits(): SelectableUnit[] {
    const out: SelectableUnit[] = [];
    if (this.localOwner === null) return out;
    if (this.intel !== null) {
      for (const e of this.intel.entities) {
        if (e.kind !== 'combatShip') continue;
        if (e.owner !== this.localOwner) continue;
        out.push({ id: e.id, kind: e.kind, owner: e.owner, x: e.pos.x, y: e.pos.y });
      }
    }
    return out;
  }

  /** Registriert einen Listener für State-Changes; gibt eine Abmelde-Funktion zurück. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private recompute(): void {
    this.localOwner = deriveLocalOwner(this.shared, this.intel);
    // Read-only Test-Hook spiegeln (nur falls window existiert — Node-Tests haben keins).
    if (typeof globalThis !== 'undefined') {
      const mirror = buildMatchStateMirror(this.shared, this.intel);
      mirror.ownShips = this.selectableUnits.map((u) => ({ id: u.id, x: u.x, y: u.y }));
      globalThis.__matchState = mirror;
    }
    for (const l of this.listeners) l();
  }
}

/** Prozessweiter Match-Store (ein Room/Client je Tab). */
export const matchStore = new ClientMatchStore();

/**
 * Modul-weites Room-Handle — gesetzt von `bindRoomToViewModel` so dass der Test-Hook darauf
 * zugreifen kann, ohne ein separates Prop-Passing zu benötigen.
 */
let _activeRoom: import('colyseus.js').Room | null = null;

/**
 * Monoton steigende Command-Version pro Ziel-Entity (LWW-Schutz, DIS-57). Lebt clientseitig,
 * damit spätere Commands frühere überschreiben — Schlüssel = Ziel-Entity-Id.
 */
const versionCounters = new Map<number, number>();

function nextVersion(targetId: number): number {
  const v = (versionCounters.get(targetId) ?? 0) + 1;
  versionCounters.set(targetId, v);
  return v;
}

/**
 * Serialisiert + sendet einen `move`-Command für die eigene Schiff-Entity über `room.send`.
 * Felder exakt gem. `Command`-Union (`type,player,entity,to,sendTick,version`). No-op, solange
 * die lokale Identität (`owner`) nicht abgeleitet ist. Gibt den gesendeten Command zurück (oder
 * null), damit Aufrufer/Tests die exakte Payload prüfen können.
 */
export function sendMoveCommand(room: Room, entity: number, to: ClientVec2): ClientCommand | null {
  const player = matchStore.owner;
  if (player === null) return null;
  const command = buildMoveCommand({
    player,
    entity,
    to,
    sendTick: matchStore.tick,
    version: nextVersion(entity),
  });
  room.send('command', command);
  return command;
}

/**
 * Serialisiert + sendet einen `build`-Command an die eigene Station über `room.send`.
 * Felder exakt gem. `Command`-Union (`type,player,station,unit,sendTick,version`). No-op, solange
 * Identität oder eigene Station unbekannt. Gibt den gesendeten Command zurück (oder null).
 */
export function sendBuildCommand(room: Room, unit: BuildableUnit): ClientCommand | null {
  const player = matchStore.owner;
  const station = matchStore.ownStationId;
  if (player === null || station === null) return null;
  const command = buildBuildCommand({
    player,
    station,
    unit,
    sendTick: matchStore.tick,
    version: nextVersion(station),
  });
  room.send('command', command);
  return command;
}
