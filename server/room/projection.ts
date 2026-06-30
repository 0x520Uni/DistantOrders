// server/room/projection.ts
// Projektionskette Sim-WorldState → Netz (DIS-64). ZWEI getrennte Ströme — die Naht-Form
// der Kernmechanik (ADR-014/DIS-A-41), JETZT in der richtigen Form, Verzögerung selbst
// erst Phase 2:
//
//   (a) projectToSchema(w, state)  → GETEILTE, statische Wahrheit ins Colyseus-MatchState:
//                                    Stationen + neutrale Asteroiden. Das Colyseus-Schema ist
//                                    EIN für alle Clients geteilter, objektiver Zustand (keine
//                                    per-Client-gefilterte Schema-View, Entscheidung 1). Da es
//                                    keine pro-Betrachter-Eigentümerschaft ausdrücken kann,
//                                    trägt es ausschließlich die Welt-Wahrheit, die für ALLE
//                                    geteilt gilt und nie verschleiert wird: die statischen
//                                    Stationen (sieg-relevant, bleiben sichtbar bis destroyed,
//                                    DIS-A-41) und die neutralen Asteroiden. MOBILE Einheiten
//                                    (miningDrone/combatShip) gehören NICHT ins geteilte Schema —
//                                    sie sind für jeweils ein Team Feind und dürfen daher nicht
//                                    als globale geteilte Wahrheit liegen; sie laufen
//                                    ausschließlich über (b).
//   (b) projectIntel(w, playerId)  → per-Spieler-Sicht auf *fremde* (Feind-)Mobile.
//                                    Phase 2 (C2/DIS-80, JETZT aktiv): fremde Einheiten kommen
//                                    aus dem per-Player-LWW-Intel-Store (getPlayerIntel) mit
//                                    echtem intelAgeTicks = currentTick - posT; eigene mobile
//                                    Einheiten bleiben Echtzeit (Age 0). Reports werden per
//                                    Team-Multicast an jedes Teammitglied geroutet (DIS-A-41).
//                                    Schema + Client-Naht bleiben unangetastet.
//
// WICHTIG: Sim-Records werden NIE direkt als Netz-Schema verwendet — immer über diese
// Projektion (ADR-015 "Sim-State ≠ Netz-State"). server/room importiert server/sim, kein
// Pixi/DOM.
//
// Float-Präzision (DIS-64, Entscheidung 3): Die Sim rechnet float64; das Schema speichert
// pos/hp als float32 (Anzeige). Keine Sonder-Annotation nötig — die @colyseus/schema-Felder
// sind als float32 deklariert; die Projektion kopiert die float64-Werte 1:1 hinein.

import type { Entity, PlayerId, TeamId, Vec2, WorldState } from '../sim/types.js';
import { getPlayerIntel } from '../sim/intel/intelStore.js';
import { EntitySchema, MatchState } from './schema.js';

/** Per-Spieler-Intel-Eintrag (Seitenkanal-Payload, KEIN Colyseus-Schema). */
export interface IntelEntity {
  id: number;
  kind: string;
  owner: number | null;
  pos: Vec2;
  hp: number;
  /** Alter des Wissens in Ticks. Phase 1 = 0 (instant); Phase 2 trägt das echte Alter. */
  intelAgeTicks: number;
}

/** Per-Spieler-Sicht auf fremde Einheiten (Seitenkanal `client.send('intel', …)`). */
export interface IntelView {
  entities: IntelEntity[];
}

/** owner-Wert einer Entity oder null (neutrale Asteroiden haben kein owner). */
function ownerOf(e: Entity): PlayerId | null {
  return 'owner' in e ? e.owner : null;
}

/** Das Team eines Spielers aus der Match-Aufstellung (`w.players`) oder null. */
function teamOfPlayer(w: WorldState, playerId: PlayerId): TeamId | null {
  for (const p of w.players) {
    if (p.id === playerId) return p.team;
  }
  return null;
}

/**
 * Entscheidet, ob eine Entity GETEILTE Wahrheit ist (gehört ins Colyseus-`MatchState`).
 *
 * Geteilt = statische, für ALLE objektive, nie verschleierte Welt-Wahrheit:
 *  - `station`  — sieg-relevant, statisch, bleibt sichtbar bis `destroyed` (DIS-A-41),
 *  - `asteroid` — neutrale, statische Ressource.
 *
 * MOBILE Einheiten (`miningDrone`/`combatShip`) sind NICHT geteilt: das globale Schema kann
 * keine pro-Betrachter-Eigentümerschaft ausdrücken, und jede Mobil-Einheit ist für genau ein
 * Team Feind. Als globale geteilte Wahrheit würde sie damit Feindpositionen verraten — die
 * harte DIS-64-Constraint („MatchState.entities enthält in P1 KEINE Feinde"). Mobile Einheiten
 * laufen daher ausschließlich über `projectIntel` (per-Spieler-Seitenkanal, Phase-2-Naht).
 */
function isSharedTruth(e: Entity): boolean {
  return e.kind === 'station' || e.kind === 'asteroid';
}

/**
 * Projiziert die GETEILTE Wahrheit aus dem WorldState ins Colyseus-`MatchState`.
 *
 * Geteilte Wahrheit (Phase 1, NICHT pro Spieler verzögert) = `isSharedTruth`:
 *  - Stationen (statisch, sieg-relevant, bleiben sichtbar — DIS-A-41),
 *  - neutrale Asteroiden (statische, nie verschleierte Welt-Wahrheit).
 *
 * Feinde — und überhaupt alle MOBILEN Einheiten — laufen NICHT über das Schema, sondern
 * ausschließlich per `projectIntel` über den per-Spieler-Seitenkanal (die Phase-2-Naht). Das
 * Colyseus-Schema ist EIN für alle Clients geteilter Zustand (keine per-Client-gefilterte
 * Schema-View, Entscheidung 1); es kann keine pro-Betrachter-Eigentümerschaft ausdrücken und
 * trägt daher nur die objektive, für alle geltende statische Welt-Wahrheit. Eine Mobil-Einheit
 * ins globale Schema zu legen würde sie ihrem Feind als geteilte Wahrheit ausliefern — genau
 * das verbietet die harte DIS-64-Constraint.
 *
 * Felder je `kind` 1:1: id, kind, pos→(x,y), owner/team, hp; `store.iron`→ironStore (Station),
 * `ore` (Asteroid). MapSchema-Key = EntityId als String. Verwaiste Schema-Einträge (Entity in
 * der Sim entfernt ODER nicht/nicht mehr geteilte Wahrheit) werden gelöscht, damit das Schema
 * dem WorldState exakt folgt.
 */
export function projectToSchema(w: WorldState, state: MatchState): void {
  state.tick = w.tick;
  state.winner = w.winner === null ? -1 : w.winner;

  // Vorhandene Keys merken, um nach dem Upsert verwaiste zu entfernen.
  const seen = new Set<string>();

  for (const e of w.entities.values()) {
    // NUR geteilte Wahrheit (Stationen + neutrale Asteroiden) ins globale Schema. Mobile
    // Einheiten (Feind für ein Team) werden übersprungen — sie laufen über projectIntel.
    if (!isSharedTruth(e)) continue;
    const key = String(e.id);
    seen.add(key);
    let row = state.entities.get(key);
    if (row === undefined) {
      row = new EntitySchema();
      state.entities.set(key, row);
    }
    row.id = e.id;
    row.kind = e.kind;
    row.x = e.pos.x;
    row.y = e.pos.y;
    if (e.kind === 'asteroid') {
      row.owner = -1;
      row.team = 0;
      row.hp = 0;
      row.ironStore = 0;
      row.ore = e.ore;
    } else {
      // station (einziger weiterer Shared-Kind): owner/team/hp + Lager-Eisen.
      row.owner = e.owner;
      row.team = e.team;
      row.hp = e.hp;
      row.ore = 0;
      row.ironStore = e.kind === 'station' ? e.store.iron : 0;
    }
  }

  // Verwaiste Schema-Einträge (in der Sim entfernt oder keine geteilte Wahrheit mehr) löschen.
  for (const key of [...state.entities.keys()]) {
    if (!seen.has(key)) state.entities.delete(key);
  }
}

/**
 * Per-Spieler-Sicht auf fremde (Feind-)Mobile + eigene mobile Flotte (Seitenkanal
 * `client.send('intel', …)`). Phase 2 (DIS-A-41 §Drei Ebenen): **zwei** Quellen, je nach
 * Eigentum, mit klarer Anti-Cheat-Grenze:
 *
 *  - **Fremde (Feind-)Einheiten** kommen NICHT mehr direkt aus `w.entities`, sondern aus dem
 *    per-Spieler **Player-Intel-Store** (`getPlayerIntel`, LWW-Merge zugestellter Reports). Der
 *    Spieler sieht nur, was über das Netz bei ihm angekommen ist — `pos`/`hp` stammen aus dem
 *    Intel-Eintrag, `intelAgeTicks = currentTick - posT` (das ECHTE Alter, > 0 bei Latenz).
 *    `destroyed`-markierte Einträge werden ausgelassen (Existenz beendet). `kind`/`owner` sind
 *    statische Identität und werden aus `w.entities` aufgelöst (kein verzögerter Zustand).
 *  - **Eigene mobile Einheiten** (miningDrone/combatShip) bleiben Echtzeit-Wahrheit der eigenen
 *    Flotte (kein Report über sich selbst) und werden — wie im bestehenden Vertrag — direkt aus
 *    `w.entities` mit `intelAgeTicks = 0` geliefert.
 *
 * Stationen (eigen wie fremd) und neutrale Asteroiden sind geteilte Wahrheit (`projectToSchema`)
 * und werden hier übersprungen. Die `IntelEntity`/`IntelView`-Form und die `projectIntel`-
 * Signatur sind Vertrag (Client/DIS-70) — unverändert.
 */
export function projectIntel(w: WorldState, playerId: PlayerId): IntelView {
  const entities: IntelEntity[] = [];
  const myTeam = teamOfPlayer(w, playerId);

  // --- Eigene mobile Flotte: Echtzeit-Wahrheit direkt aus der Sim (Age 0) ----------
  for (const e of w.entities.values()) {
    if (e.kind === 'station' || e.kind === 'asteroid') continue; // geteilte Wahrheit / neutral
    if (ownerOf(e) !== playerId) continue; // nur eigene mobile Einheiten hier
    entities.push({
      id: e.id,
      kind: e.kind,
      owner: playerId,
      pos: { x: e.pos.x, y: e.pos.y },
      hp: 'hp' in e ? e.hp : 0,
      intelAgeTicks: 0,
    });
  }

  // --- Fremde Einheiten: verzögerte Sicht aus dem per-Spieler Intel-Store ----------
  // F-011: AUSSCHLIESSLICH aus dem Store-Eintrag rendern — die statische Identität
  // (kind/owner/team) liegt seit dem Erst-Kontakt im Eintrag, daher NICHT an die
  // Live-Entity (`w.entities`) hängen. Sonst verschwände ein getöteter Feind SOFORT aus
  // der Sicht des Spielers, sobald die Sim ihn entfernt — also bevor der verzögerte
  // `destroyed`-Report ankommt (Null-Verzögerung = Bruch der Informationsverzögerung).
  // Der Geist bleibt damit stehen (mit wachsendem Alter), bis ein ZUGESTELLTER
  // `destroyed`-Report `entry.destroyed` setzt (oder der Client-Contact-Timeout greift).
  const intel = getPlayerIntel(playerId);
  if (intel !== undefined) {
    for (const entry of intel.values()) {
      if (entry.destroyed) continue; // zugestellter `destroyed`-Report → Existenz beendet
      if (entry.kind === 'station' || entry.kind === 'asteroid') continue; // geteilte Wahrheit
      if (entry.owner === null) continue; // neutrale/teamlose Einheit → kein Intel-Ziel
      // Eigene Einheiten kommen oben (Echtzeit); defensiv eigene/Team-Einträge auslassen.
      if (entry.owner === playerId) continue;
      if (myTeam !== null && entry.team === myTeam) continue;
      entities.push({
        id: entry.entityId,
        kind: entry.kind,
        owner: entry.owner,
        pos: { x: entry.pos.x, y: entry.pos.y },
        hp: entry.hp,
        intelAgeTicks: w.tick - entry.posT,
      });
    }
  }

  return { entities };
}

/**
 * Server-seitige Spiegelung der Render-Perspektive aus dem Dev-Overlay (DIS-73,
 * `client/view/perspective.ts`). Strukturell deckungsgleich, damit ein Client seine Wahl
 * über den Dev-Seitenkanal an den Server durchreichen kann (Dev-Pfad). KEIN Vue/DOM —
 * reine Datenform.
 *
 * - `player`   — der für `playerId` projizierte, verzögerte Intel-Strom (Anti-Cheat-Sicht).
 * - `observer` — die ungefilterte Beobachter-Sicht (keine Verzögerung, alle Mobile).
 */
export type Perspective =
  | { mode: 'player'; playerId: PlayerId }
  | { mode: 'observer' };

/**
 * Ungefilterte Beobachter-Sicht auf ALLE mobilen Einheiten (Observer-Spektator, J1).
 * Echtzeit-Wahrheit direkt aus `w.entities`, `intelAgeTicks = 0` — KEINE Verzögerung,
 * KEINE per-Spieler-Filterung. Stationen + neutrale Asteroiden bleiben geteilte Wahrheit
 * (`projectToSchema`) und werden hier übersprungen, exakt wie in `projectIntel`.
 *
 * D1 bereitet diesen Hook NUR vor; die ausgereifte Observer-Projektion (z.B. Sicht-Aging,
 * separate Spektator-Aufbereitung) liefert J1 — die `IntelView`-Form bleibt Vertrag.
 */
export function projectObserverIntel(w: WorldState): IntelView {
  const entities: IntelEntity[] = [];
  for (const e of w.entities.values()) {
    if (e.kind === 'station' || e.kind === 'asteroid') continue; // geteilte Wahrheit / neutral
    entities.push({
      id: e.id,
      kind: e.kind,
      owner: ownerOf(e),
      pos: { x: e.pos.x, y: e.pos.y },
      hp: 'hp' in e ? e.hp : 0,
      intelAgeTicks: 0,
    });
  }
  return { entities };
}

/**
 * Dispatcht die per-Client-Intel-Projektion auf die gewählte Render-Perspektive (Dev-Overlay,
 * DIS-73). Der Normalfall ist `{mode:'player', playerId: <eigener Spieler>}` → die verzögerte,
 * anti-cheat-gefilterte Eigensicht (`projectIntel`). Wählt ein Client im Dev-Overlay eine andere
 * Spieler-Perspektive oder Observer, wird der entsprechende Strom geliefert (Dev-Pfad):
 *
 *  - `player`   → `projectIntel(w, playerId)` (verzögerte Sicht genau dieses Spielers).
 *  - `observer` → `projectObserverIntel(w)` (ungefilterte Beobachter-Sicht, J1-Hook).
 *
 * Die Anti-Cheat-Grenze bleibt: für `player` kommt fremder Intel ausschließlich aus dem
 * Player-Intel-Store (zugestellte Reports). `observer` ist bewusst ungefiltert — eine reine
 * Spektator-/Dev-Sicht, im Match-Slot nie der Default.
 */
export function projectIntelForPerspective(w: WorldState, perspective: Perspective): IntelView {
  if (perspective.mode === 'observer') return projectObserverIntel(w);
  return projectIntel(w, perspective.playerId);
}
