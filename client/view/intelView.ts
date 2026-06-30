// client/view/intelView.ts
// Dünnes Client-View-Model zwischen Netz-Schicht und RenderBackend (DIS-70, KB DIS-A-41).
//
// Es führt die ZWEI Eingangsströme der Projektions-Naht (DIS-64, ADR-014/DIS-A-41) zu der
// einen `VisualEntity[]`-Liste für `RenderBackend.sync(...)` zusammen:
//
//   (a) applySharedState(state)  → GETEILTE, statische Wahrheit aus dem Colyseus-`MatchState`
//                                  (eigene/Team-Stationen + neutrale Asteroiden + winner + tick).
//   (b) applyIntel(view)         → per-Spieler-Seitenkanal-Sicht auf FREMDE (Feind-)Mobile +
//                                  Stationen (`client.send('intel', …)`).
//
// **Phase 2 (DIS-82 / D2):** der Intel-Strom füttert pro Entität einen kurzen rollenden
// Replay-Puffer. `toVisualEntities(nowTick)` rendert mit festem Versatz `RENDER_DELAY_TICKS`
// HINTER dem neuesten Sample und interpoliert glatt über `pos`+`vel` zwischen zwei Samples —
// weiche, verzögerte Bewegung (DIS-A-41 §Weiche Darstellung). Eine späte Korrektur, die das
// gezeigte Bild verschiebt, gleitet bei kleiner Distanz sanft hinüber und springt bei großer
// (`CORRECTION_SNAP_DIST`). Reißt der Strom ab, friert die letzte Position ein.
//
// **Phase 2 (DIS-83 / D3):** Altern & Vergessen (DIS-A-41 §Altern). Jede Intel-`VisualEntity`
// trägt einen `ageBucket` (frisch/alt/sehr alt aus `currentTick − posT`) und einen `fade`-Wert
// für den Contact-Timeout: MOBILE Einheiten (Drohnen/Schiffe) ohne Update für
// `CONTACT_TIMEOUT_TICKS` faden aus und verschwinden dann von der Karte — ihre Existenz bleibt
// als Track erhalten (bis ein 'destroyed' sie entfernt). STATISCHE Einheiten (Stationen,
// Asteroiden) altern NUR visuell, kennen kein Timeout. Buckets/Fade treiben NUR die Darstellung
// (gerendert von F1/PrimitiveBackend), NICHT das Löschen. Reine View-Logik (Puffer + Interpolation
// + Klassifikation), keine Sim-/Spiel-Logik. Die geteilte Wahrheit (a) bleibt statisches
// Pass-through und gewinnt bei id-Überschneidung.
//
// WICHTIG (CLAUDE.md / ADR-016): `client/` importiert NIE `server/sim`. Daher sind
// `VisualEntity`/`Vec2`/`EntityKind` die clientseitigen Render-Typen (aus DIS-65); die
// Shared-Schema-Form, die Intel-Payload-Form UND die INTEL_CONFIG-Werte werden hier als
// clientseitige STRUKTURTYPEN/Konstanten GESPIEGELT (kein Import von server/sim oder dem
// Colyseus-Schema-Runtime).

import type { AgeBucket, EntityKind, Vec2, VisualEntity } from '../render/RenderBackend.js';
import type { MarkerEvent } from '../ui/mapMarkers.js';

/**
 * Clientseitige Spiegelung der für die weiche Darstellung relevanten `INTEL_CONFIG`-Werte
 * (DIS-A-41 §INTEL_CONFIG). **Bewusst gespiegelt, NICHT aus `server/sim` importiert** (ADR-016).
 *
 * - `RENDER_DELAY_TICKS` (=6): Versatz des Interpolationspuffers hinter dem neuesten Sample.
 * - `CORRECTION_SNAP_DIST`: Schwelle für späte Korrektur — darunter sanftes Gleiten, ab hier
 *   harter Sprung. DIS-A-41 listet `0` als „Startwert offen" (→ DIS-41); `0` würde jede
 *   Korrektur zum Sprung machen und die Gleit-Logik nie greifen lassen. Clientseitig daher ein
 *   sinnvoller Default ungleich 0; exakter Balancing-Wert bleibt offen (DIS-41).
 */
export const RENDER_DELAY_TICKS = 6;
export const CORRECTION_SNAP_DIST = 50;

/**
 * Age-Bucket-Schwellen (DIS-A-41 §Altern, gespiegelt aus `INTEL_CONFIG` — NICHT aus `server/sim`
 * importiert, ADR-016). Ein Intel-Eintrag ist `'fresh'` solange `intelAgeTicks < AGE_FRESH_TICKS`
 * (< 5 s), `'old'` solange `< AGE_OLD_TICKS` (5–30 s), sonst `'veryOld'` (> 30 s). Die Buckets
 * treiben NUR die Darstellung (Verblassen/Unsicherheit, gerendert von F1), NICHT das Löschen.
 */
export const AGE_FRESH_TICKS = 300;
export const AGE_OLD_TICKS = 1800;

/**
 * Contact-Timeout für MOBILE Einheiten (DIS-A-41 §Altern, gespiegelt aus `INTEL_CONFIG`). Bekommt
 * eine mobile Entität für so viele Ticks kein Update, fadet ihr Bild aus und verschwindet dann von
 * der Karte — ihre *Existenz* bleibt aber in `knownEnemies`, bis `destroyed` gemeldet wird (hier:
 * der Track bleibt erhalten, wird nur nicht mehr ausgegeben). STATISCHE Einheiten (Stationen,
 * Asteroiden) altern nur visuell und kennen KEIN Timeout — sie bleiben sichtbar bis `destroyed`.
 */
export const CONTACT_TIMEOUT_TICKS = 180;

/**
 * Karenz nach dem vollständigen Ausfaden, bevor ein MOBILER Track endgültig vergessen (aus der
 * `tracks`-Map gelöscht) wird (F-014). Während `CONTACT_TIMEOUT_TICKS .. +TRACK_GC_GRACE_TICKS`
 * ist die Einheit zwar von der Karte (fade<=0), ihr Track bleibt aber kurz erhalten, damit ein
 * spätes Update sie als denselben Kontakt re-akquirieren kann; danach wird der Track freigegeben
 * (verhindert langsames Client-Speicherwachstum). Ein DANACH eintreffendes Update legt einen
 * frischen Track an (neuer Erstkontakt) — korrekt, das alte Wissen ist abgelaufen.
 */
export const TRACK_GC_GRACE_TICKS = 60;

/** Anzahl gepufferter Samples pro Entität — knapp über `RENDER_DELAY_TICKS` reicht fürs Replay. */
const MAX_SAMPLES_PER_ENTITY = 16;

/**
 * Clientseitige Sicht auf EINE Entity der geteilten Wahrheit (spiegelt `EntitySchema` aus
 * `server/room/schema.ts` strukturell — KEIN Import des Colyseus-Schema-Runtime/server-Code).
 * `owner == -1` markiert neutrale Entities (Asteroiden); Vec2 ist zu `x`/`y` abgeflacht.
 */
export interface SharedEntitySnapshot {
  id: number;
  kind: string;
  x: number;
  y: number;
  /** PlayerId oder -1 für neutrale Entities (Asteroiden). */
  owner: number;
  team: number;
  hp: number;
  ironStore: number;
  ore: number;
}

/**
 * Clientseitiger Strukturtyp der geteilten Schema-Wahrheit (spiegelt `MatchState`). Die
 * `entities` werden als iterierbare Liste übergeben (eine `MapSchema` ist iterierbar) — das
 * View-Model braucht nur Lese-Iteration, keinen Map-Zugriff.
 */
export interface MatchStateSnapshot {
  tick: number;
  /** Sieger-Team oder -1, solange das Match läuft. */
  winner: number;
  entities: Iterable<SharedEntitySnapshot>;
}

/** Clientseitige Spiegelung von `IntelEntity` (Seitenkanal-Payload, KEIN Colyseus-Schema). */
export interface IntelEntity {
  id: number;
  kind: string;
  owner: number | null;
  pos: Vec2;
  /**
   * Geschwindigkeit zum Sample-Zeitpunkt (Einheiten pro Tick) — Futter für die weiche
   * Interpolation (DIS-A-41). Optional, da ältere/statische Meldungen sie weglassen können;
   * fehlt sie, wird mit 0 interpoliert (reine Linear-Interpolation zwischen Samples).
   */
  vel?: Vec2;
  hp: number;
  /** Alter des Wissens in Ticks beim Empfang. Daraus wird der Sample-Tick abgeleitet. */
  intelAgeTicks: number;
}

/** Clientseitige Spiegelung von `IntelView` (per-Spieler-Sicht auf Fremde, Seitenkanal). */
export interface IntelView {
  entities: IntelEntity[];
}

/** Ein gepuffertes Replay-Sample einer Entität, an einem Sample-Tick verankert. */
interface ReplaySample {
  /** Tick, zu dem dieses Sample gilt (= Empfangs-`nowTick` − `intelAgeTicks`). */
  tick: number;
  pos: Vec2;
  vel: Vec2;
  hp: number;
  intelAgeTicks: number;
}

/** Rollende Sample-Spur einer Entität plus die zuletzt GEZEIGTE Position (für Korrektur-Glide). */
interface EntityTrack {
  kind: string;
  owner: number | null;
  samples: ReplaySample[];
  /** Zuletzt von `toVisualEntities` ausgegebene Position — Basis der späten Korrektur. */
  lastShown: Vec2 | null;
}

/** `kind`-String defensiv auf den clientseitigen `EntityKind` abbilden. */
function asEntityKind(kind: string): EntityKind {
  return kind as EntityKind;
}

function dist(a: Vec2, b: Vec2): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return Math.sqrt(dx * dx + dy * dy);
}

/**
 * Age-Bucket aus dem Intel-Alter (DIS-A-41 §Altern): `'fresh'` < `AGE_FRESH_TICKS`,
 * `'old'` < `AGE_OLD_TICKS`, sonst `'veryOld'`. Treibt nur die Darstellung, nicht das Löschen.
 */
function ageBucketOf(intelAgeTicks: number): AgeBucket {
  if (intelAgeTicks < AGE_FRESH_TICKS) return 'fresh';
  if (intelAgeTicks < AGE_OLD_TICKS) return 'old';
  return 'veryOld';
}

/**
 * MOBILE Einheiten (Drohnen/Schiffe) unterliegen dem Contact-Timeout; STATISCHE (Stationen,
 * Asteroiden) altern nur visuell, kein Timeout (DIS-A-41 §Altern). Klassifikation rein über
 * `kind` — `client/` kennt die Sim nicht, spiegelt nur die `EntityKind`-Werte (DIS-65).
 */
function isStaticKind(kind: string): boolean {
  return kind === 'station' || kind === 'asteroid';
}

/**
 * Dünnes Client-View-Model: nimmt geteilten Schema-State + per-Spieler-Intel und liefert die
 * gemergte `VisualEntity[]`-Liste fürs Rendern. Phase 2 (DIS-82): der Intel-Strom füttert einen
 * rollenden Replay-Puffer; `toVisualEntities(nowTick)` interpoliert mit `RENDER_DELAY_TICKS`-
 * Versatz über pos+vel und korrigiert spät eintreffende Verschiebungen per Snap/Glide.
 */
export interface IntelViewModel {
  applySharedState(state: MatchStateSnapshot): void; // geteilte Wahrheit aus dem Colyseus-Schema
  applyIntel(view: IntelView): void; // per-Spieler-Sicht auf Fremde (Seitenkanal)
  toVisualEntities(nowTick: number): VisualEntity[]; // gemergte Liste für RenderBackend.sync(...)
}

/**
 * Replay-Implementierung des View-Models (Phase 2 / DIS-82).
 *
 * Merge-Regel (unverändert ggü. P1): geteilte Einheiten (eigene/Team/Asteroiden) + Intel-
 * Einheiten (Fremde) → eine Liste; bei id-Überschneidung gewinnt die GETEILTE Wahrheit.
 *
 * Intel-Pfad: jede `applyIntel`-Meldung wird als Sample (verankert an `nowTick − intelAgeTicks`)
 * in den rollenden Puffer der Entität gehängt. `toVisualEntities(nowTick)` rendert die Entität
 * an `renderTick = nowTick − RENDER_DELAY_TICKS`, glatt über pos+vel zwischen den zwei
 * umgebenden Samples interpoliert.
 */
export class PassThroughIntelView implements IntelViewModel {
  private shared: MatchStateSnapshot | null = null;
  private tracks = new Map<number, EntityTrack>();
  /** Zuletzt bekannter Tick aus der geteilten Wahrheit — verankert eintreffende Intel-Samples. */
  private latestKnownTick = 0;

  applySharedState(state: MatchStateSnapshot): void {
    this.shared = state;
    this.latestKnownTick = state.tick;
  }

  applyIntel(view: IntelView): void {
    for (const e of view.entities) {
      const sampleTick = this.latestKnownTick - e.intelAgeTicks;
      let track = this.tracks.get(e.id);
      if (track === undefined) {
        track = { kind: e.kind, owner: e.owner, samples: [], lastShown: null };
        this.tracks.set(e.id, track);
      }
      track.kind = e.kind;
      track.owner = e.owner;

      const sample: ReplaySample = {
        tick: sampleTick,
        pos: { x: e.pos.x, y: e.pos.y },
        vel: e.vel ? { x: e.vel.x, y: e.vel.y } : { x: 0, y: 0 },
        hp: e.hp,
        intelAgeTicks: e.intelAgeTicks,
      };

      const samples = track.samples;
      const last = samples[samples.length - 1];
      if (last && sampleTick <= last.tick) {
        // Out-of-order / Duplikat: dasselbe oder älteres Sample-Tick ersetzt den Eintrag,
        // statt die monotone Spur zu brechen (späte Korrektur trägt die neuen Werte).
        if (last.tick === sampleTick) {
          samples[samples.length - 1] = sample;
        }
        // Echt älter als das letzte Sample: ignorieren (LWW nach Sample-Tick).
      } else {
        samples.push(sample);
        if (samples.length > MAX_SAMPLES_PER_ENTITY) samples.shift();
      }
    }
  }

  toVisualEntities(nowTick: number): VisualEntity[] {
    const out: VisualEntity[] = [];
    const sharedIds = new Set<number>();

    // (a) Geteilte Wahrheit zuerst — sie gewinnt bei id-Überschneidung. Statisches Pass-through.
    if (this.shared !== null) {
      for (const e of this.shared.entities) {
        sharedIds.add(e.id);
        const neutral = e.owner < 0;
        out.push({
          id: e.id,
          kind: asEntityKind(e.kind),
          owner: neutral ? null : e.owner,
          pos: { x: e.x, y: e.y },
          rot: 0,
          intelAgeTicks: 0,
          ageBucket: 'fresh', // geteilte Echtzeit-Wahrheit ist nie veraltet
          fade: 1,
        });
      }
    }

    // (b) Intel-Replay (Fremde). Bei id-Überschneidung übersprungen (Shared gewinnt).
    const renderTick = nowTick - RENDER_DELAY_TICKS;
    for (const [id, track] of this.tracks) {
      if (sharedIds.has(id)) continue;
      if (track.samples.length === 0) continue;

      // Contact-Timeout (DIS-A-41 §Altern): Zeit seit dem letzten eingetroffenen Sample.
      // STATISCHE Einheiten kennen kein Timeout (fade bleibt 1); MOBILE faden über
      // CONTACT_TIMEOUT_TICKS aus und verschwinden danach von der Karte — der Track (und damit
      // die Existenz in knownEnemies) bleibt aber erhalten, bis ein 'destroyed' ihn entfernt.
      const isStatic = isStaticKind(track.kind);
      const latestSampleTick = track.samples[track.samples.length - 1]!.tick;
      const sinceUpdate = nowTick - latestSampleTick;
      let fade = 1;
      if (!isStatic && sinceUpdate > 0) {
        fade = 1 - sinceUpdate / CONTACT_TIMEOUT_TICKS;
        if (fade <= 0) {
          // Voll ausgefadet: von der Karte nehmen. Nach einer kurzen Karenz wird der MOBILE
          // Track endgültig vergessen (F-014: GC gegen langsames Speicherwachstum) — bis dahin
          // bleibt er erhalten, damit ein spätes Update als derselbe Kontakt re-akquiriert.
          if (sinceUpdate > CONTACT_TIMEOUT_TICKS + TRACK_GC_GRACE_TICKS) {
            this.tracks.delete(id);
          }
          continue;
        }
        if (fade > 1) fade = 1;
      }

      const sampled = this.sampleTrack(track, renderTick);
      // Späte Korrektur: gegen die zuletzt GEZEIGTE Position abgleichen (Snap/Glide).
      const shownPos = this.correct(track, sampled.pos);
      track.lastShown = shownPos;

      // Live-Alter = currentTick − posT (DIS-A-41 §Altern): nowTick minus dem Tick, auf den
      // sich das gezeigte Sample bezieht. Steigt weiter, solange kein neues Update eintrifft.
      const liveAge = Math.max(0, nowTick - sampled.sampleTick);

      out.push({
        id,
        kind: asEntityKind(track.kind),
        owner: track.owner,
        pos: { x: shownPos.x, y: shownPos.y },
        rot: 0,
        intelAgeTicks: liveAge,
        ageBucket: ageBucketOf(liveAge),
        fade,
      });
    }

    return out;
  }

  /**
   * Anzahl aktuell gehaltener Intel-Tracks (Test-/Diagnose-Naht für F-014). Wächst mit jedem
   * neuen Fremdkontakt, schrumpft, sobald ein voll ausgefadeter MOBILER Track nach der Karenz
   * (`CONTACT_TIMEOUT_TICKS + TRACK_GC_GRACE_TICKS`) in `toVisualEntities`/`pruneStale` vergessen
   * wird.
   */
  trackCount(): number {
    return this.tracks.size;
  }

  /**
   * Gibt voll ausgefadete MOBILE Tracks frei, deren letztes Sample länger als
   * `CONTACT_TIMEOUT_TICKS + TRACK_GC_GRACE_TICKS` zurückliegt (F-014). Dieselbe GC-Regel wie in
   * `toVisualEntities`, hier ohne Rendern aufrufbar (Test-Naht / expliziter Sweep). STATISCHE
   * Tracks (Stationen/Asteroiden) kennen kein Timeout und werden NIE vergessen.
   */
  pruneStale(nowTick: number): void {
    for (const [id, track] of this.tracks) {
      if (track.samples.length === 0) continue;
      if (isStaticKind(track.kind)) continue;
      const latestSampleTick = track.samples[track.samples.length - 1]!.tick;
      const sinceUpdate = nowTick - latestSampleTick;
      if (sinceUpdate > CONTACT_TIMEOUT_TICKS + TRACK_GC_GRACE_TICKS) {
        this.tracks.delete(id);
      }
    }
  }

  /**
   * Interpoliert die Track-Position an `renderTick`, glatt über pos+vel zwischen den zwei
   * umgebenden Samples. Liegt `renderTick` vor dem ersten / nach dem letzten Sample, wird die
   * Randposition eingefroren (Kontaktverlust/Aufwärmen darf springen). Das Altern/Vergessen
   * (Age-Buckets + Contact-Timeout, D3) wertet `toVisualEntities` darüber aus.
   */
  private sampleTrack(
    track: EntityTrack,
    renderTick: number,
  ): { pos: Vec2; hp: number; intelAgeTicks: number; sampleTick: number } {
    const samples = track.samples;
    const first = samples[0]!;
    const last = samples[samples.length - 1]!;

    // Vor dem ersten Sample: erstes einfrieren.
    if (renderTick <= first.tick) {
      return { pos: { x: first.pos.x, y: first.pos.y }, hp: first.hp, intelAgeTicks: first.intelAgeTicks, sampleTick: first.tick };
    }
    // Strom riss ab / hinter dem neuesten Sample: letzte Position einfrieren (darf springen).
    if (renderTick >= last.tick) {
      return { pos: { x: last.pos.x, y: last.pos.y }, hp: last.hp, intelAgeTicks: last.intelAgeTicks, sampleTick: last.tick };
    }

    // Zwei umgebende Samples a (<= renderTick) und b (> renderTick) suchen.
    let a = first;
    let b = last;
    for (let i = 0; i < samples.length - 1; i++) {
      const s0 = samples[i]!;
      const s1 = samples[i + 1]!;
      if (s0.tick <= renderTick && renderTick < s1.tick) {
        a = s0;
        b = s1;
        break;
      }
    }

    const span = b.tick - a.tick;
    const t = span > 0 ? (renderTick - a.tick) / span : 0;
    const dt = renderTick - a.tick;

    // Glatt über pos+vel: Hermite-artig — pos von a/b plus vel-Beitrag, linear geblendet.
    const ax = a.pos.x + a.vel.x * dt;
    const ay = a.pos.y + a.vel.y * dt;
    const bdt = renderTick - b.tick; // <= 0
    const bx = b.pos.x + b.vel.x * bdt;
    const by = b.pos.y + b.vel.y * bdt;
    const pos: Vec2 = {
      x: ax + (bx - ax) * t,
      y: ay + (by - ay) * t,
    };

    // hp/Alter vom näheren Sample.
    const near = t < 0.5 ? a : b;
    return { pos, hp: near.hp, intelAgeTicks: near.intelAgeTicks, sampleTick: near.tick };
  }

  /**
   * Späte Korrektur (DIS-A-41 §Weiche Darstellung): Distanz zwischen zuletzt gezeigter und neu
   * berechneter Position entscheidet — `< CORRECTION_SNAP_DIST` sanft hinübergleiten,
   * `>= CORRECTION_SNAP_DIST` harter Sprung auf die neue Position.
   */
  private correct(track: EntityTrack, target: Vec2): Vec2 {
    const prev = track.lastShown;
    if (prev === null) return { x: target.x, y: target.y };
    const d = dist(prev, target);
    if (d >= CORRECTION_SNAP_DIST) {
      // Weit: ehrlicher Sprung.
      return { x: target.x, y: target.y };
    }
    // Nah: sanft hinübergleiten (halbe Distanz pro Frame — bleibt weich, konvergiert).
    const k = 0.5;
    return {
      x: prev.x + (target.x - prev.x) * k,
      y: prev.y + (target.y - prev.y) * k,
    };
  }
}

// --- Marker-Event-Derivation (I1/DIS-92, KB DIS-A-44 Basis-Stufe) -----------------------------
//
// Relevante Ereignisse für Map-Marker/Pings werden HIER aus den bereits vorhandenen Client-
// Datenströmen (geteilte Wahrheit + per-Spieler-Intel) abgeleitet — KEINE neue Server-Logik,
// reine View-Derivation (`client/` importiert NIE `server/sim`). Zwei der drei Marker-Kategorien
// stammen aus diesem Strom; die dritte (`command-error`) speist App.vue aus dem 'ack'-Kanal (E2).
//
//   - `enemy-contact`  — ein FREMDES Intel-Entity, dessen id im VORHERIGEN Intel-Snapshot noch
//                        nicht vorkam (neuer Feindkontakt). Position = Intel-`pos`.
//   - `station-danger` — eine EIGENE Station (geteilte Wahrheit, owner == localOwner), deren `hp`
//                        gegenüber dem vorherigen Snapshot GESUNKEN ist (unter Beschuss / `hit`).
//                        Position = Stations-Position aus der geteilten Wahrheit.

/**
 * Zustandsbehafteter, aber sim-freier Helfer: vergleicht aufeinanderfolgende Snapshots und
 * liefert die NEU aufgetretenen Marker-Ereignisse. Lebt clientseitig (eine Instanz je Stage),
 * hält nur die Diff-Basis (bekannte Feind-Ids + letzte Stations-hp). Reine Wert-Logik, testbar
 * ohne DOM/Pixi.
 */
export class MarkerEventTracker {
  /** Zuletzt im Intel-Strom gesehene FREMDE Entity-Ids (Diff-Basis für „neuer Kontakt"). */
  private knownEnemies = new Set<number>();
  /** Zuletzt bekannte hp je EIGENER Station (Diff-Basis für „hp gesunken / hit"). */
  private lastStationHp = new Map<number, number>();

  /**
   * Setzt die Diff-Basis zurück (F-023): leert die bekannten Feind-Ids und die letzten
   * Stations-hp. Aufzurufen bei einem In-Place-Match-Reset (erkannte Tick-Regression in
   * MapMarkers.vue), damit Erst-Kontakt-/Erst-Treffer-Pings der NEUEN Runde nicht still
   * verschluckt werden, weil die Diff-Basis noch aus der alten Runde stammt.
   */
  reset(): void {
    this.knownEnemies = new Set<number>();
    this.lastStationHp = new Map<number, number>();
  }

  /**
   * Wertet einen frischen Intel-Strom gegen die bekannten Feind-Ids aus und liefert für jeden
   * NEU aufgetauchten FREMDEN Kontakt (owner != localOwner, owner != null) ein
   * `enemy-contact`-Ereignis an dessen `pos`. Aktualisiert die Diff-Basis.
   *
   * Solange `localOwner === null` (Identität noch nicht abgeleitet) wird KEIN Kontakt gemeldet
   * und die Diff-Basis NICHT geseedet (F-022): in der Pre-Identity-Phase sind eigene Schiffe nicht
   * von Feinden unterscheidbar, ein Ping würde fälschlich für eigene Einheiten feuern. Erst sobald
   * die Identität steht, beginnt die Ableitung — der dann erste Snapshot ist der echte Erstkontakt.
   */
  enemyContacts(view: IntelView, localOwner: number | null): MarkerEvent[] {
    // Pre-Identity-Guard (F-022): ohne bekannte Identität nicht ableiten und Diff-Basis nicht
    // seeden, sonst entstehen falsche enemy-contact-Pings für eigene Schiffe.
    if (localOwner === null) return [];

    const events: MarkerEvent[] = [];
    const seen = new Set<number>();
    for (const e of view.entities) {
      seen.add(e.id);
      if (e.owner === null) continue; // neutrale Einträge sind kein Feindkontakt
      if (e.owner === localOwner) continue; // eigene Einheit, kein Kontakt (Identität steht hier)
      if (this.knownEnemies.has(e.id)) continue; // bereits bekannt → kein NEUER Kontakt
      events.push({
        category: 'enemy-contact',
        pos: { x: e.pos.x, y: e.pos.y },
        entityId: e.id,
      });
    }
    this.knownEnemies = seen;
    return events;
  }

  /**
   * Wertet die geteilte Wahrheit gegen die zuletzt bekannten Stations-hp aus und liefert für jede
   * EIGENE Station (owner == localOwner), deren `hp` GESUNKEN ist, ein `station-danger`-Ereignis
   * an der Stations-Position. Aktualisiert die Diff-Basis. No-op solange `localOwner === null`.
   */
  stationDanger(state: MatchStateSnapshot, localOwner: number | null): MarkerEvent[] {
    const events: MarkerEvent[] = [];
    for (const e of state.entities) {
      if (e.kind !== 'station') continue;
      if (localOwner === null || e.owner !== localOwner) continue;
      const prev = this.lastStationHp.get(e.id);
      if (prev !== undefined && e.hp < prev) {
        events.push({
          category: 'station-danger',
          pos: { x: e.x, y: e.y },
          entityId: e.id,
        });
      }
      this.lastStationHp.set(e.id, e.hp);
    }
    return events;
  }
}
