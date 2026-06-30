// server/sim/types.ts
// Typ- und Daten-Fundament des headless Sim-Kerns (server-only, keine
// Colyseus/Pixi/DOM-Abhängigkeit). Reflektierte Namen (Entity-Felder, Enum-Werte,
// Resource-Key 'iron', RngState-Felder) sind Vertrag — nicht umbenennen.
// Siehe .claude/rules/typescript-sim.md (ADR-014 Snapshot, ADR-015 D Replay).

// Command/BuildOrder/ScheduledMessage sind in commands.ts (DIS-57) konkret
// definiert; hier nur als Typ re-importiert, damit WorldState/Station sie
// referenzieren können, ohne sie zu duplizieren.
import type { BuildOrder, Command, ScheduledMessage } from './commands.js';
export type { BuildOrder, Command, ScheduledMessage } from './commands.js';
// Switch-Zustand pro Spieler (aktive Station + Command-Lock, G1/DIS-87). Liegt
// in `systems/stationSwitch.ts`; hier nur als Typ re-importiert, damit
// WorldState ihn referenzieren kann, ohne ihn zu duplizieren.
import type { PlayerSwitchState } from './systems/stationSwitch.js';
export type { PlayerSwitchState } from './systems/stationSwitch.js';

export type EntityId = number;
export type PlayerId = number;
export type TeamId = number;

export type Vec2 = { x: number; y: number };

export type ResourceKey = 'iron';
export type Stockpile = Record<ResourceKey, number>;

export type EntityKind = 'station' | 'miningDrone' | 'combatShip' | 'scoutDrone' | 'asteroid';
export type MineState = 'idle' | 'toField' | 'mining' | 'toHome' | 'unloading';

/**
 * Betriebsmodus einer Scout-Drohne (DIS-90/H1, DIS-A-14 §Scout-Drohnen). Nur
 * `perimeter` ist hier autonom implementiert (kreisförmige Patrouille um die
 * Heimatstation); `prospector` und `contact` sind H2 — die Enum-Werte sind
 * additiv vorhanden, ihr Verhalten ist hier ein bewusst markierter No-op-Stub.
 */
export type ScoutMode = 'perimeter' | 'prospector' | 'contact';

/**
 * Ein lokaler Sensor-Kontakt (sim-intern, Echtzeit — NICHT das verzögerte
 * Player-Intel, DIS-A-41 §Drei Ebenen). Pro beobachteter Entität merkt sich der
 * Beobachter, seit wann der Kontakt besteht (`firstTick`) und wann er zuletzt im
 * Radius gesehen wurde (`lastTick`). Diese Übergänge sind das Trigger-Futter für
 * die Report-Erzeugung (B2/DIS-78) — hier wird NICHTS gemeldet/eingereiht.
 */
export interface SensorContact {
  /** Beobachtete Entität. */
  id: EntityId;
  /** Tick, in dem der Kontakt erstmals aufgenommen wurde. */
  firstTick: number;
  /** Letzter Tick, in dem die Entität im Sensorradius lag. */
  lastTick: number;
}

/**
 * Lokaler Sensor-State einer beobachtenden Einheit (sim-intern, deterministisch).
 * `contacts` = aktuell im Radius befindliche Kontakte (Insertion-Order =
 * Reihenfolge der Erst-Erfassung, stabil). `lost` = die in DIESEM Tick verloren
 * gegangenen Kontakte (transient pro Tick neu befüllt) — der „lost"-Übergang für
 * B2. Kein History-Array, kein PRNG.
 */
export interface LocalSensorState {
  contacts: Map<EntityId, SensorContact>;
  lost: SensorContact[];
}

// PRNG-Zustand als Daten (serialisierbar) — NICHT als () => number.
// Eine Closure im State bricht Snapshot/Reconnect (ADR-014) und das
// deterministische Replay-Resume aus Seed+Cursor (ADR-015 D).
export interface RngState {
  seed: number;
  cursor: number;
}

interface Base {
  id: EntityId;
  kind: EntityKind;
  pos: Vec2;
  vel: Vec2;
}

export interface Station extends Base {
  kind: 'station';
  owner: PlayerId;
  team: TeamId;
  hp: number;
  maxHp: number;
  store: Stockpile;
  queue: BuildOrder[];
  /**
   * Sensor-Reichweite der Station (Weltkoordinaten). Optional: fehlt sie an
   * Bestands-Entities, fällt `sensorSystem` auf `STATS.station.sensorRadius`
   * zurück (kein Bruch bestehender Konstruktionsstellen).
   */
  sensorRadius?: number;
  /**
   * Lokaler Sensor-State (Echtzeit, sim-intern) — von `sensorSystem` (Schritt 7)
   * lazy initialisiert. Optional, damit bestehende Entity-Konstruktion (mapgen,
   * Produktion, Tests) unverändert bleibt.
   */
  sensors?: LocalSensorState;
}

export interface MiningDrone extends Base {
  kind: 'miningDrone';
  owner: PlayerId;
  team: TeamId;
  hp: number;
  speed: number;
  cargo: number;
  cargoCap: number;
  miningRate: number;
  sensorRadius: number;
  homeStation: EntityId;
  mineState: MineState;
  targetField: EntityId | null;
  /**
   * Lokaler Sensor-State (Echtzeit, sim-intern) — von `sensorSystem` (Schritt 7)
   * lazy initialisiert. Optional, damit bestehende Entity-Konstruktion unverändert
   * bleibt.
   */
  sensors?: LocalSensorState;
}

/**
 * Autonome Aufklärungs-Drohne (DIS-90/H1, DIS-A-14 §Scout-Drohnen). NICHT direkt
 * per move-Command steuerbar (wie miningDrone) — sie folgt regelbasiert ihrem
 * `mode`. Größerer `sensorRadius` als die Mining-Drohne (mehr Aufklärung; speist
 * dieselbe lokale Sensor-/Report-Kette wie alle sensorfähigen Einheiten). Der
 * Perimeter-Modus patrouilliert deterministisch kreisförmig um `homeStation`;
 * `patrolAngle` (Radiant) ist der serialisierbare Patrouillen-Zustand, der pro
 * Tick um einen festen Schritt vorrückt (kein PRNG, kein Date.now).
 */
export interface ScoutDrone extends Base {
  kind: 'scoutDrone';
  owner: PlayerId;
  team: TeamId;
  hp: number;
  speed: number;
  sensorRadius: number;
  homeStation: EntityId;
  mode: ScoutMode;
  /** Aktueller Patrouillen-Winkel (Radiant) um die Heimatstation (Perimeter-Modus). */
  patrolAngle: number;
  /**
   * Lokaler Sensor-State (Echtzeit, sim-intern) — von `sensorSystem` (Schritt 7)
   * lazy initialisiert. Optional, damit bestehende Entity-Konstruktion unverändert
   * bleibt.
   */
  sensors?: LocalSensorState;
}

export interface CombatShip extends Base {
  kind: 'combatShip';
  owner: PlayerId;
  team: TeamId;
  hp: number;
  speed: number;
  sensorRadius: number;
  weapon: { range: number; damage: number; fireRateTicks: number; cooldownTicks: number };
  moveTarget: Vec2 | null;
  /**
   * Lokaler Sensor-State (Echtzeit, sim-intern) — von `sensorSystem` (Schritt 7)
   * lazy initialisiert. Optional, damit bestehende Entity-Konstruktion unverändert
   * bleibt.
   */
  sensors?: LocalSensorState;
}

export interface Asteroid extends Base {
  kind: 'asteroid';
  ore: number;
  oreMax: number;
}

export type Entity = Station | MiningDrone | CombatShip | ScoutDrone | Asteroid;

export interface WorldState {
  tick: number;
  seed: number;
  rng: RngState; // Daten, nicht () => number — sonst nicht serialisierbar
  entities: Map<EntityId, Entity>;
  nextId: EntityId;
  players: { id: PlayerId; team: TeamId }[];
  commands: Command[];
  messageQueue: ScheduledMessage[];
  /**
   * Monoton steigender Sequenz-Zähler — deterministischer Tie-Break für die
   * messageQueue bei gleichem arrivalTick (kein PRNG). Serialisierbar.
   */
  msgSeq: number;
  /**
   * Stationswechsel-Zustand pro Spieler (G1/DIS-87): die explizit gewählte aktive
   * Station + ein evtl. unterwegs befindlicher Wechsel (Command-Lock). Liegt am
   * Spieler (nicht an der Station) und ist serialisierbar/deterministisch.
   * Fehlt ein Eintrag, gilt die Default-Auflösung (kleinste Owner-EntityId).
   */
  stationSwitch: Map<PlayerId, PlayerSwitchState>;
  winner: TeamId | null;
}
