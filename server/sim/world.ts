// server/sim/world.ts
// WorldState-Helfer: Erstellen, Entities hinzufügen/entfernen, nach kind filtern,
// sowie serialize/deserialize. Reine Daten-Operationen, keine System-Logik.
// entities ist eine Map<EntityId, Entity> mit stabiler Insertion-Order (ADR-015).

import type { Entity, EntityId, EntityKind, PlayerSwitchState, RngState, WorldState } from './types.js';
import { createRng } from './prng.js';

/** JSON-fähige Projektion eines WorldState (Map → Array, rng als reine Daten). */
export interface SerializableWorld {
  tick: number;
  seed: number;
  rng: RngState;
  entities: Entity[];
  nextId: EntityId;
  players: { id: PlayerId; team: TeamId }[];
  commands: WorldState['commands'];
  messageQueue: WorldState['messageQueue'];
  msgSeq: number;
  /** Switch-Zustand pro Spieler (G1/DIS-87), Map → Array für JSON. */
  stationSwitch: { player: PlayerId; state: PlayerSwitchState }[];
  winner: WorldState['winner'];
}

// lokale Re-Aliase nur für die Serializable-Form (keine neuen Vertragsnamen)
type PlayerId = number;
type TeamId = number;

/**
 * Entity-Eingabe für addEntity: jede Union-Variante ohne ihr (world-vergebenes) `id`.
 * Distributiv über die Union, damit varianten-spezifische Felder erhalten bleiben
 * (ein nicht-distributives `Omit<Entity,'id'>` würde sie auf gemeinsame Keys reduzieren).
 */
export type EntityInit = Entity extends infer E ? (E extends Entity ? Omit<E, 'id'> : never) : never;

/** Frischer, leerer WorldState aus einem Seed. */
export function createWorld(seed: number): WorldState {
  return {
    tick: 0,
    seed,
    rng: createRng(seed),
    entities: new Map<EntityId, Entity>(),
    nextId: 1,
    players: [],
    commands: [],
    messageQueue: [],
    msgSeq: 0,
    stationSwitch: new Map(),
    winner: null,
  };
}

/**
 * Fügt eine Entity hinzu; der World vergibt die nächste steigende EntityId.
 * `partial` ist die Entity ohne `id` (die der World zuweist).
 */
export function addEntity(w: WorldState, partial: EntityInit): EntityId {
  const id = w.nextId;
  w.nextId = id + 1;
  const entity = { ...partial, id } as Entity;
  w.entities.set(id, entity);
  return id;
}

/** Entfernt eine Entity; gibt true zurück, wenn sie existierte. */
export function removeEntity(w: WorldState, id: EntityId): boolean {
  return w.entities.delete(id);
}

/** Alle Entities eines bestimmten kind (Insertion-Order erhalten). */
export function byKind<T extends Entity>(w: WorldState, kind: EntityKind): T[] {
  const out: T[] = [];
  for (const e of w.entities.values()) {
    if (e.kind === kind) out.push(e as T);
  }
  return out;
}

/** WorldState → reines, JSON-fähiges Objekt (entities als Array, rng als Daten). */
export function serialize(w: WorldState): SerializableWorld {
  return {
    tick: w.tick,
    seed: w.seed,
    rng: { seed: w.rng.seed, cursor: w.rng.cursor },
    entities: Array.from(w.entities.values()),
    nextId: w.nextId,
    players: w.players.map((p) => ({ id: p.id, team: p.team })),
    commands: w.commands.slice(),
    messageQueue: w.messageQueue.slice(),
    msgSeq: w.msgSeq,
    stationSwitch: Array.from(w.stationSwitch, ([player, state]) => ({
      player,
      state: { active: state.active, pending: state.pending },
    })),
    winner: w.winner,
  };
}

/** Rekonstruiert einen WorldState aus seiner serialisierten Form (Map wieder aufbauen). */
export function deserialize(data: SerializableWorld): WorldState {
  const entities = new Map<EntityId, Entity>();
  for (const e of data.entities) {
    entities.set(e.id, e);
  }
  return {
    tick: data.tick,
    seed: data.seed,
    rng: { seed: data.rng.seed, cursor: data.rng.cursor },
    entities,
    nextId: data.nextId,
    players: data.players.map((p) => ({ id: p.id, team: p.team })),
    commands: data.commands.slice(),
    messageQueue: data.messageQueue.slice(),
    msgSeq: data.msgSeq,
    stationSwitch: new Map(
      (data.stationSwitch ?? []).map((e) => [
        e.player,
        { active: e.state.active, pending: e.state.pending },
      ]),
    ),
    winner: data.winner,
  };
}
