// server/sim/config.ts
// Sim-Konstanten: Tick-Rate, Platzhalter-Stats, Map-Params, Message/Report-Konstanten.
// Alle Dauern in Ticks (60 Ticks = 1 s). Reine Daten, keine Logik.
// Werte sind Platzhalter (Balancing folgt in eigenen Tickets).

/** Kanonische Simulationsfrequenz: 60 Hz fixed tick. 60 Ticks = 1 Sekunde. */
export const TICK_RATE = 60;

/** Sekunden → Ticks (ganzzahlig aufrunden). */
export function secondsToTicks(seconds: number): number {
  return Math.round(seconds * TICK_RATE);
}

/** Platzhalter-Stats pro Einheitentyp (Balancing folgt). */
export const STATS = {
  station: {
    hp: 1000,
    maxHp: 1000,
    // Sensor-Reichweite der Station (Weltkoordinaten). Stationen sind die
    // primäre stationäre Intel-Quelle (DIS-A-41) → größerer Radius als Schiffe.
    // Platzhalter, Balancing folgt.
    sensorRadius: 300,
  },
  miningDrone: {
    hp: 30,
    speed: 1.5,
    cargoCap: 50,
    miningRate: 2, // Erz pro Tick beim Minen
    sensorRadius: 120,
  },
  combatShip: {
    hp: 120,
    speed: 2.0,
    sensorRadius: 200,
    weapon: { range: 80, damage: 8, fireRateTicks: 30, cooldownTicks: 0 },
  },
  scoutDrone: {
    hp: 25,
    speed: 2.5,
    // Größerer Sensor-Radius als die Mining-Drohne (120) — mehr Aufklärung
    // (DIS-A-14 §Scout-Drohnen). Platzhalter, Balancing folgt.
    sensorRadius: 240,
  },
  asteroid: {
    ore: 500,
    oreMax: 500,
  },
} as const;

/**
 * Platzhalter-Baukosten pro Einheitentyp (Balancing folgt). Nur Resource-Key
 * 'iron' (einzige Ressource in Phase 1). Beim Einreihen eines `build`-Commands
 * wird `cost.iron` aus `station.store.iron` abgezogen.
 */
export const BUILD_COST = {
  miningDrone: { iron: 50 },
  combatShip: { iron: 100 },
  scoutDrone: { iron: 40 },
} as const;

/** Bau-Dauer pro Einheitentyp in Ticks (Platzhalter; Balancing folgt). */
export const BUILD_TIME_TICKS = {
  miningDrone: 120,
  combatShip: 300,
  scoutDrone: 90,
} as const;

/**
 * Scout-Drohnen-Parameter (DIS-90/H1, DIS-A-14 §Scout-Drohnen). Treiben den
 * autonomen Perimeter-Modus: kreisförmige Patrouille um die Heimatstation.
 * `PERIMETER_RADIUS` = Bahnradius (Weltkoordinaten), `PERIMETER_ANGULAR_STEP` =
 * fester Winkel-Vorschub PRO TICK (Radiant) → geschlossene, deterministische
 * Bahn (kein PRNG/Date.now). Platzhalter, Balancing folgt.
 */
export const SCOUT = {
  /** Bahnradius der Perimeter-Patrouille um die Heimatstation. */
  PERIMETER_RADIUS: 400,
  /** Winkel-Vorschub pro Tick (Radiant); volle Runde in ~2π/step Ticks. */
  PERIMETER_ANGULAR_STEP: 0.01,
} as const;

/** Karten-Parameter. Kreisförmige Karte mit Radius R. */
export const MAP = {
  /** Karten-Radius (Weltkoordinaten). */
  R: 2000,
  /** Spawn-Radius der Stationen: 0.8 * R vom Zentrum. */
  spawnRadiusFactor: 0.8,
  /** Asteroiden-Cluster-Parameter. */
  asteroids: {
    clusterCount: 6,
    perClusterMin: 4,
    perClusterMax: 10,
    clusterRadius: 250,
  },
} as const;

/** Spawn-Radius in Weltkoordinaten (abgeleitet). */
export const SPAWN_RADIUS = MAP.R * MAP.spawnRadiusFactor;

/** Report-/Intel-Konstanten (Phase 2; hier Platzhalter). */
export const REPORT = {
  /** Periodisches Snapshot-Intervall in Ticks (Korrektur-Reports). */
  snapshotIntervalTicks: 300,
} as const;

/**
 * Intel-/Report-Parameterblock (DIS-A-41 §INTEL_CONFIG). Treibt die
 * Report-Erzeugung (B2/DIS-78), den späteren Intel-Merge (C1) und die
 * Client-Replay-Darstellung. Werte aus der Spezifikation übernommen; Balancing
 * offener Felder (`RENDER_DELAY_TICKS`/`CORRECTION_SNAP_DIST`/`CONTACT_TIMEOUT_TICKS`)
 * folgt (DIS-41). Feldnamen sind Vertrag (B2/C1 lesen sie) — nicht umbenennen.
 *
 * ⚠️ Determinismus: `OBSERVER_STRATEGY='nearest'` ist die einzige stabile (PRNG-freie)
 * Wahl für die Sim — `'random'` bliebe bewusst nur ein Spezifikations-Platzhalter.
 */
export const INTEL_CONFIG = {
  /** Standortmeldung alle N Ticks, solange ein Kontakt in Sicht ist (~30/s). */
  REPORT_RATE_TICKS: 2,
  /** Wer meldet bei mehreren Beobachtern desselben Kontakts. */
  OBSERVER_STRATEGY: 'nearest' as 'nearest' | 'random',
  /** Mobil: so lange ohne Update → Fade-Out, dann von der Karte (Darstellung). */
  CONTACT_TIMEOUT_TICKS: 180,
  /** < dieser Alter (Ticks) = „frisch". */
  AGE_FRESH_TICKS: 300,
  /** Zwischen FRESH und diesem Wert = „alt", darüber = „sehr alt". */
  AGE_OLD_TICKS: 1800,
  /** Client-Interpolationspuffer hinter dem neuesten Sample (Anzeige). */
  RENDER_DELAY_TICKS: 6,
  /** Korrektur darunter sanft gleiten, darüber harter Sprung (Startwert offen). */
  CORRECTION_SNAP_DIST: 0,
  /**
   * Mindest-Eigenlatenz eines Reports, dessen Quelle == Senke ist (Station meldet
   * selbst, Drohne klinkt an ihrer eigenen aktiven Station ein). Verhindert die
   * Zustellung im selben Tick — konsistent zu `COMMS_CONFIG.MIN_LATENCY_TICKS`.
   */
  MIN_REPORT_LATENCY_TICKS: 1,
} as const;

/**
 * Kommunikationsnetz-Parameter (DIS-A-36). Grundlage für Knotenklassen,
 * Kantenkosten und Routing (Dijkstra/Hops folgen in A2/A3). Kosten sind in
 * Ticks (60 Hz fixed tick). Startwerte sind grobe Annahmen — Balancing folgt
 * (DIS-22/23/24).
 *
 * ⚠️ Die Feldnamen sind VERTRAG: A2 (Routing) und A3 lesen sie. Nicht umbenennen.
 */
export const COMMS_CONFIG = {
  /** Welt-Distanz → Ticks bei Faktor 1. */
  LATENCY_SCALE: 0.01,
  /** typeFactor Station↔Station (schnellstes Backbone). */
  FACTOR_STATION_STATION: 1.0,
  /** typeFactor wenn ein Relay-Schiff an der Kante beteiligt ist. */
  FACTOR_RELAY: 1.3,
  /** typeFactor sonst (Schiff/Endpunkt). */
  FACTOR_SHIP: 2.0,
  /** Untergrenze pro Kante — selbst Nachbarn nie 0 Ticks. */
  MIN_LATENCY_TICKS: 1,
  /** Maximale Hop-Anzahl (Zyklus-/Pathologie-Schutz, A2/A3). */
  MAX_HOPS: 8,
  /** Maximale Linkreichweite; Infinity = rein kostenbasiert (ADR-007-pur). */
  MAX_LINK_RANGE: Infinity,
  /** Bei Verlust ein Nack erzeugen (A3). */
  NACK_ON_LOSS: true,
} as const;
