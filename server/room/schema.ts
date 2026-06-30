// server/room/schema.ts
// Netz-State für den MatchRoom (Colyseus @colyseus/schema, v3).
//
// WICHTIG (ADR-015 "Sim-State ≠ Netz-State"): Dies ist KEIN Sim-Record. Der interne
// WorldState (server/sim/world.ts) wird über die Projektionskette (projection.ts) in
// dieses Schema überführt — Sim-Records werden NIE direkt als Netz-Schema verwendet.
//
// SCOPE (DIS-64, Phase 1): Das Schema trägt **nur die statische geteilte Wahrheit** —
// Stationen + neutrale Asteroiden + winner + tick. MOBILE Einheiten
// (miningDrone/combatShip) gehören NICHT ins geteilte Schema. Jede Mobil-/Feindsicht
// läuft per-Spieler über den Intel-Seitenkanal (projectIntel, client.send('intel', …)).
//
// Float-Präzision (DIS-64, Entscheidung 3): Positionen/HP werden als float32 ins Schema
// projiziert (Anzeige-Genauigkeit). Die Sim rechnet weiter float64 (Server-Wahrheit).
//
// Feld-Annotation via `defineTypes` (decorator-frei) statt `@type`, damit das bestehende
// tsconfig (ohne `experimentalDecorators`) unverändert bleibt — die Klassen sind trotzdem
// vollwertige @colyseus/schema-Klassen.
//
// NOTE: Spieler-Slots sind NICHT im Schema. Colyseus v3 (3.0.76) hat einen Bug, bei dem
// ArraySchema<Schema> beim zweiten Full-State-Encode (joinender zweiter Client) abstürzt,
// wenn die ArraySchema vorher mutiert wurde. Da der Client state.players nie liest (er
// braucht nur entities/tick/winner), entfällt der Array ganz. Slot-Tracking lebt
// server-seitig in MatchRoom.slots.

import { Schema, MapSchema, defineTypes } from '@colyseus/schema';

/**
 * Geteilte Sicht auf EINE statische Entity (Station oder neutraler Asteroid). Felder je
 * `kind` 1:1 aus der Sim projiziert (projectToSchema). `owner` = -1 für neutrale Entities
 * (Asteroiden); `ironStore` nur für Stationen sinnvoll; `ore` nur für Asteroiden. Vec2 ist
 * zu `x`/`y` (float32) abgeflacht. Nicht-zutreffende Felder bleiben 0.
 */
export class EntitySchema extends Schema {
  id = 0;
  kind = '';
  x = 0;
  y = 0;
  /** Sim-`owner` (PlayerId) oder -1 für neutrale Entities (Asteroiden). */
  owner = -1;
  team = 0;
  hp = 0;
  /** Lager-Eisen einer Station (`store.iron`); sonst 0. */
  ironStore = 0;
  /** Verbleibendes Erz eines Asteroiden (`ore`); sonst 0. */
  ore = 0;
}

defineTypes(EntitySchema, {
  id: 'uint32',
  kind: 'string',
  x: 'float32',
  y: 'float32',
  owner: 'int16',
  team: 'uint8',
  hp: 'float32',
  ironStore: 'float32',
  ore: 'float32',
});

/**
 * Über das Netz synchronisierter Match-Zustand — NUR geteilte Wahrheit.
 *
 * - `tick`    — aktueller Sim-Tick (kanonische Uhr, 60 Hz).
 * - `winner`  — Sieger-Team oder -1, solange das Match läuft (Schema kann kein `null`).
 * - `entities`— statische geteilte Wahrheit: Stationen + neutrale Asteroiden (MapSchema, Key =
 *               EntityId-String). MOBILE Einheiten (miningDrone/combatShip) sind NICHT enthalten —
 *               sie laufen ausschließlich über projectIntel (per-Spieler-Seitenkanal).
 */
export class MatchState extends Schema {
  tick = 0;
  /** Sieger-Team; -1 solange kein Sieger feststeht (Schema hat kein `null`). */
  winner = -1;
  entities = new MapSchema<EntitySchema>();
}

defineTypes(MatchState, {
  tick: 'uint32',
  winner: 'int16',
  entities: { map: EntitySchema },
});
