// client/view/intelView.spec.ts
// Reiner Wert-Test (kein DOM) des Client-View-Models (DIS-70). Prüft die Phase-1-Merge-Regel:
// geteilte Wahrheit (eigene/Asteroiden) aus dem Schema + Fremde aus dem Intel-Strom → eine
// gemergte VisualEntity-Liste, alle mit intelAgeTicks==0; bei id-Überschneidung gewinnt Shared.

import { describe, it, expect } from 'vitest';
import {
  PassThroughIntelView,
  MarkerEventTracker,
  RENDER_DELAY_TICKS,
  CORRECTION_SNAP_DIST,
  AGE_FRESH_TICKS,
  AGE_OLD_TICKS,
  CONTACT_TIMEOUT_TICKS,
  TRACK_GC_GRACE_TICKS,
  type IntelView,
  type MatchStateSnapshot,
  type SharedEntitySnapshot,
} from './intelView.js';
import type { VisualEntity } from '../render/RenderBackend.js';

function sharedState(entities: SharedEntitySnapshot[]): MatchStateSnapshot {
  return { tick: 10, winner: -1, entities };
}

/** Geteilte Wahrheit nur für den Tick-Anker (keine Entities) — verankert Intel-Sample-Ticks. */
function tickAnchor(tick: number): MatchStateSnapshot {
  return { tick, winner: -1, entities: [] };
}

describe('PassThroughIntelView', () => {
  it('merges shared truth (own/asteroids) with intel (foreigners), all intelAgeTicks==0', () => {
    const vm = new PassThroughIntelView();

    vm.applySharedState(
      sharedState([
        // eigene Station (geteilte Wahrheit)
        { id: 1, kind: 'station', x: 100, y: 0, owner: 1, team: 1, hp: 1000, ironStore: 50, ore: 0 },
        // neutraler Asteroid (geteilte Wahrheit, owner=-1)
        { id: 2, kind: 'asteroid', x: 0, y: 200, owner: -1, team: 0, hp: 0, ironStore: 0, ore: 500 },
      ]),
    );

    vm.applyIntel({
      entities: [
        // fremdes combatShip (Seitenkanal-Intel)
        { id: 7, kind: 'combatShip', owner: 2, pos: { x: -50, y: -50 }, hp: 80, intelAgeTicks: 0 },
      ],
    });

    const out: VisualEntity[] = vm.toVisualEntities(10);

    // 2 shared + 1 intel = 3 Einträge
    expect(out).toHaveLength(3);

    const byId = new Map(out.map((e) => [e.id, e]));

    // Station aus Shared
    const station = byId.get(1)!;
    expect(station.kind).toBe('station');
    expect(station.owner).toBe(1);
    expect(station.pos).toEqual({ x: 100, y: 0 });

    // Asteroid aus Shared — neutral → owner null
    const asteroid = byId.get(2)!;
    expect(asteroid.kind).toBe('asteroid');
    expect(asteroid.owner).toBeNull();

    // Fremde aus Intel
    const ship = byId.get(7)!;
    expect(ship.kind).toBe('combatShip');
    expect(ship.owner).toBe(2);
    expect(ship.pos).toEqual({ x: -50, y: -50 });

    // Phase-1-Invariante: alle intelAgeTicks == 0
    for (const e of out) {
      expect(e.intelAgeTicks).toBe(0);
    }
  });

  it('on id overlap shared truth wins over intel', () => {
    const vm = new PassThroughIntelView();

    vm.applySharedState(
      sharedState([
        { id: 5, kind: 'station', x: 10, y: 20, owner: 1, team: 1, hp: 1000, ironStore: 0, ore: 0 },
      ]),
    );

    // Intel trägt dieselbe id 5 mit abweichenden Werten — muss verworfen werden.
    const intel: IntelView = {
      entities: [
        { id: 5, kind: 'combatShip', owner: 2, pos: { x: 999, y: 999 }, hp: 1, intelAgeTicks: 0 },
      ],
    };
    vm.applyIntel(intel);

    const out = vm.toVisualEntities(0);

    // Nur ein Eintrag für id 5 — die geteilte Wahrheit.
    expect(out).toHaveLength(1);
    const e = out[0]!;
    expect(e.id).toBe(5);
    expect(e.kind).toBe('station');
    expect(e.owner).toBe(1);
    expect(e.pos).toEqual({ x: 10, y: 20 });
  });
});

describe('PassThroughIntelView replay buffer + interpolation (DIS-82)', () => {
  it('renders RENDER_DELAY_TICKS behind the newest sample, interpolated between two samples', () => {
    const vm = new PassThroughIntelView();

    // Zwei Samples derselben Fremd-Entität: bei Tick 0 @ x=0, bei Tick 10 @ x=100 (vel=10/Tick).
    // Anker-Tick je Meldung über die geteilte Wahrheit; intelAgeTicks=0 ⇒ sampleTick == anchor.
    vm.applySharedState(tickAnchor(0));
    vm.applyIntel({
      entities: [{ id: 7, kind: 'combatShip', owner: 2, pos: { x: 0, y: 0 }, vel: { x: 10, y: 0 }, hp: 100, intelAgeTicks: 0 }],
    });
    vm.applySharedState(tickAnchor(10));
    vm.applyIntel({
      entities: [{ id: 7, kind: 'combatShip', owner: 2, pos: { x: 100, y: 0 }, vel: { x: 10, y: 0 }, hp: 100, intelAgeTicks: 0 }],
    });

    // nowTick=12 ⇒ renderTick = 12 - RENDER_DELAY_TICKS(6) = 6 — liegt ZWISCHEN den Samples (0,10).
    expect(RENDER_DELAY_TICKS).toBe(6);
    const out = vm.toVisualEntities(12);
    const ship = out.find((e) => e.id === 7)!;

    // Zwischenposition: nicht das neueste Sample (x=100), sondern ~ Tick 6 ⇒ x≈60.
    expect(ship.pos.x).toBeGreaterThan(0);
    expect(ship.pos.x).toBeLessThan(100);
    expect(ship.pos.x).toBeCloseTo(60, 5);
  });

  it('freezes the last position when the stream stops (contact loss may snap)', () => {
    const vm = new PassThroughIntelView();
    vm.applySharedState(tickAnchor(10));
    vm.applyIntel({
      entities: [{ id: 9, kind: 'combatShip', owner: 2, pos: { x: 50, y: 50 }, vel: { x: 0, y: 0 }, hp: 100, intelAgeTicks: 0 }],
    });

    // renderTick hinter dem letzten Sample (tick=10), aber noch innerhalb des Contact-Timeouts:
    // letzte Position eingefroren (Fade/Verschwinden ab CONTACT_TIMEOUT_TICKS prüft D3 separat).
    const out = vm.toVisualEntities(100);
    const ship = out.find((e) => e.id === 9)!;
    expect(ship.pos).toEqual({ x: 50, y: 50 });
  });

  it('late correction below CORRECTION_SNAP_DIST glides (does not snap)', () => {
    const vm = new PassThroughIntelView();

    // Frame 1: zeigt die Entität an x=0 (Sample bei Tick 0, eingefroren).
    vm.applySharedState(tickAnchor(0));
    vm.applyIntel({
      entities: [{ id: 3, kind: 'combatShip', owner: 2, pos: { x: 0, y: 0 }, vel: { x: 0, y: 0 }, hp: 100, intelAgeTicks: 0 }],
    });
    const first = vm.toVisualEntities(6).find((e) => e.id === 3)!;
    expect(first.pos).toEqual({ x: 0, y: 0 });

    // Verspätete kleine Korrektur (< CORRECTION_SNAP_DIST): neues Sample bei x=10.
    const smallShift = CORRECTION_SNAP_DIST / 5; // sicher unter der Snap-Schwelle
    vm.applySharedState(tickAnchor(1));
    vm.applyIntel({
      entities: [{ id: 3, kind: 'combatShip', owner: 2, pos: { x: smallShift, y: 0 }, vel: { x: 0, y: 0 }, hp: 100, intelAgeTicks: 0 }],
    });
    // renderTick hinter dem neuesten Sample ⇒ Ziel = smallShift; Korrektur muss GLEITEN.
    const glided = vm.toVisualEntities(7).find((e) => e.id === 3)!;
    expect(glided.pos.x).toBeGreaterThan(0); // bewegte sich vom alten Bild weg
    expect(glided.pos.x).toBeLessThan(smallShift); // aber NICHT direkt auf das Ziel (kein Sprung)
  });

  it('late correction at/above CORRECTION_SNAP_DIST snaps hard', () => {
    const vm = new PassThroughIntelView();

    vm.applySharedState(tickAnchor(0));
    vm.applyIntel({
      entities: [{ id: 4, kind: 'combatShip', owner: 2, pos: { x: 0, y: 0 }, vel: { x: 0, y: 0 }, hp: 100, intelAgeTicks: 0 }],
    });
    const first = vm.toVisualEntities(6).find((e) => e.id === 4)!;
    expect(first.pos).toEqual({ x: 0, y: 0 });

    // Große Korrektur (>= CORRECTION_SNAP_DIST): harter Sprung direkt auf das Ziel.
    const bigShift = CORRECTION_SNAP_DIST + 100;
    vm.applySharedState(tickAnchor(1));
    vm.applyIntel({
      entities: [{ id: 4, kind: 'combatShip', owner: 2, pos: { x: bigShift, y: 0 }, vel: { x: 0, y: 0 }, hp: 100, intelAgeTicks: 0 }],
    });
    const snapped = vm.toVisualEntities(7).find((e) => e.id === 4)!;
    expect(snapped.pos.x).toBeCloseTo(bigShift, 5); // direkt am Ziel — Sprung
  });
});

describe('PassThroughIntelView age buckets + contact timeout (DIS-83 / D3)', () => {
  /** Intel-Sample bei Tick 0 (anchor=0, intelAgeTicks=0 ⇒ sampleTick=0). */
  function seedMobileAt0(vm: PassThroughIntelView, id: number): void {
    vm.applySharedState(tickAnchor(0));
    vm.applyIntel({
      entities: [{ id, kind: 'combatShip', owner: 2, pos: { x: 0, y: 0 }, vel: { x: 0, y: 0 }, hp: 100, intelAgeTicks: 0 }],
    });
  }

  it('classifies an entity younger than AGE_FRESH_TICKS as fresh', () => {
    const vm = new PassThroughIntelView();
    seedMobileAt0(vm, 7);
    // liveAge = nowTick (gefroren auf das Sample bei Tick 0). Innerhalb des Contact-Timeouts
    // wählen, damit die mobile Einheit noch sichtbar ist; liveAge < AGE_FRESH_TICKS ⇒ fresh.
    const nowTick = 100;
    expect(nowTick).toBeLessThan(AGE_FRESH_TICKS);
    expect(nowTick).toBeLessThan(CONTACT_TIMEOUT_TICKS);
    const e = vm.toVisualEntities(nowTick).find((x) => x.id === 7)!;
    expect(e.ageBucket).toBe('fresh');
  });

  it('classifies an entity between the thresholds as old', () => {
    const vm = new PassThroughIntelView();
    // Statisch, damit kein Contact-Timeout greift (mobile wäre bei diesem Alter schon weg).
    vm.applySharedState(tickAnchor(0));
    vm.applyIntel({
      entities: [{ id: 8, kind: 'station', owner: 2, pos: { x: 0, y: 0 }, vel: { x: 0, y: 0 }, hp: 1000, intelAgeTicks: 0 }],
    });
    const nowTick = (AGE_FRESH_TICKS + AGE_OLD_TICKS) / 2; // zwischen den Schwellen
    const e = vm.toVisualEntities(nowTick).find((x) => x.id === 8)!;
    expect(nowTick).toBeGreaterThanOrEqual(AGE_FRESH_TICKS);
    expect(nowTick).toBeLessThan(AGE_OLD_TICKS);
    expect(e.ageBucket).toBe('old');
  });

  it('classifies an entity older than AGE_OLD_TICKS as veryOld', () => {
    const vm = new PassThroughIntelView();
    vm.applySharedState(tickAnchor(0));
    vm.applyIntel({
      entities: [{ id: 9, kind: 'asteroid', owner: -1, pos: { x: 0, y: 0 }, vel: { x: 0, y: 0 }, hp: 0, intelAgeTicks: 0 }],
    });
    const e = vm.toVisualEntities(AGE_OLD_TICKS + 100).find((x) => x.id === 9)!;
    expect(e.ageBucket).toBe('veryOld');
  });

  it('mobile unit without update for CONTACT_TIMEOUT_TICKS disappears from the map', () => {
    const vm = new PassThroughIntelView();
    seedMobileAt0(vm, 11);

    // Kurz nach dem Update noch sichtbar (fade > 0).
    const stillThere = vm.toVisualEntities(10).find((x) => x.id === 11);
    expect(stillThere).toBeDefined();
    expect(stillThere!.fade).toBeGreaterThan(0);
    expect(stillThere!.fade).toBeLessThanOrEqual(1);

    // Nach CONTACT_TIMEOUT_TICKS ohne Update voll ausgefadet ⇒ nicht mehr in der Liste.
    const gone = vm.toVisualEntities(CONTACT_TIMEOUT_TICKS + 10).find((x) => x.id === 11);
    expect(gone).toBeUndefined();
  });

  it('static unit (no contact timeout) stays visible past CONTACT_TIMEOUT_TICKS', () => {
    const vm = new PassThroughIntelView();
    vm.applySharedState(tickAnchor(0));
    vm.applyIntel({
      entities: [{ id: 12, kind: 'station', owner: 2, pos: { x: 0, y: 0 }, vel: { x: 0, y: 0 }, hp: 1000, intelAgeTicks: 0 }],
    });

    // Weit jenseits des Timeouts: statisch ⇒ bleibt sichtbar, fade voll.
    const e = vm.toVisualEntities(CONTACT_TIMEOUT_TICKS + 500).find((x) => x.id === 12);
    expect(e).toBeDefined();
    expect(e!.fade).toBe(1);
  });
});

describe('PassThroughIntelView track lifecycle / GC (F-014 / F-035)', () => {
  /** Intel-Sample bei Tick 0 (anchor=0, intelAgeTicks=0 ⇒ sampleTick=0). */
  function seedMobileAt(vm: PassThroughIntelView, id: number, anchor: number): void {
    vm.applySharedState(tickAnchor(anchor));
    vm.applyIntel({
      entities: [
        { id, kind: 'combatShip', owner: 2, pos: { x: 0, y: 0 }, vel: { x: 0, y: 0 }, hp: 100, intelAgeTicks: 0 },
      ],
    });
  }

  it('GCs a faded mobile track once stale beyond the grace window (trackCount drops)', () => {
    const vm = new PassThroughIntelView();
    seedMobileAt(vm, 21, 0);
    expect(vm.trackCount()).toBe(1);

    // Innerhalb des Contact-Timeouts: noch gefadet sichtbar, Track bleibt.
    vm.toVisualEntities(10);
    expect(vm.trackCount()).toBe(1);

    // Voll ausgefadet, aber innerhalb der GC-Karenz: von der Karte, Track noch erhalten
    // (späte Re-Akquise möglich).
    const withinGrace = CONTACT_TIMEOUT_TICKS + Math.floor(TRACK_GC_GRACE_TICKS / 2);
    expect(vm.toVisualEntities(withinGrace).find((e) => e.id === 21)).toBeUndefined();
    expect(vm.trackCount()).toBe(1);

    // Jenseits Timeout + Karenz: der Track wird endgültig vergessen (GC).
    const beyondGrace = CONTACT_TIMEOUT_TICKS + TRACK_GC_GRACE_TICKS + 1;
    vm.toVisualEntities(beyondGrace);
    expect(vm.trackCount()).toBe(0);
  });

  it('pruneStale() frees stale mobile tracks without rendering, leaves static tracks', () => {
    const vm = new PassThroughIntelView();
    seedMobileAt(vm, 22, 0);
    // Statischer Track (Station) — kennt kein Timeout, darf NIE vergessen werden.
    vm.applyIntel({
      entities: [
        { id: 23, kind: 'station', owner: 2, pos: { x: 5, y: 5 }, vel: { x: 0, y: 0 }, hp: 1000, intelAgeTicks: 0 },
      ],
    });
    expect(vm.trackCount()).toBe(2);

    vm.pruneStale(CONTACT_TIMEOUT_TICKS + TRACK_GC_GRACE_TICKS + 1);

    // Nur der mobile (22) ist weg; die Station (23) bleibt.
    expect(vm.trackCount()).toBe(1);
  });

  it('a re-acquired enemy after GC makes a fresh track', () => {
    const vm = new PassThroughIntelView();
    seedMobileAt(vm, 24, 0);

    // Über Timeout + Karenz altern lassen → GC.
    vm.toVisualEntities(CONTACT_TIMEOUT_TICKS + TRACK_GC_GRACE_TICKS + 1);
    expect(vm.trackCount()).toBe(0);

    // Re-Akquise mit demselben id, deutlich später: neuer Track (Erstkontakt der neuen Sichtung).
    const reTick = CONTACT_TIMEOUT_TICKS + TRACK_GC_GRACE_TICKS + 100;
    vm.applySharedState(tickAnchor(reTick));
    vm.applyIntel({
      entities: [
        { id: 24, kind: 'combatShip', owner: 2, pos: { x: 200, y: 0 }, vel: { x: 0, y: 0 }, hp: 50, intelAgeTicks: 0 },
      ],
    });
    expect(vm.trackCount()).toBe(1);

    // Frischer Track ⇒ frisch sichtbar an der NEUEN Position (kein eingefrorenes altes Sample).
    const e = vm.toVisualEntities(reTick).find((x) => x.id === 24)!;
    expect(e).toBeDefined();
    expect(e.pos.x).toBeCloseTo(200, 5);
    expect(e.fade).toBeGreaterThan(0);
  });
});

describe('MarkerEventTracker.enemyContacts pre-identity guard (F-022 / F-035)', () => {
  function intel(entities: IntelView['entities']): IntelView {
    return { entities };
  }

  it('emits NO self-ping while localOwner is unknown and does not seed the diff base', () => {
    const tracker = new MarkerEventTracker();

    // Pre-Identity (localOwner === null): eigenes Schiff (owner 1) im Strom — KEIN Kontakt-Ping.
    const pre = tracker.enemyContacts(
      intel([{ id: 30, kind: 'combatShip', owner: 1, pos: { x: 0, y: 0 }, hp: 100, intelAgeTicks: 0 }]),
      null,
    );
    expect(pre).toEqual([]);

    // Sobald die Identität steht (localOwner === 1), bleibt die EIGENE Einheit gefiltert —
    // und weil die Diff-Basis pre-identity NICHT geseedet wurde, gibt es trotzdem keinen Ping.
    const own = tracker.enemyContacts(
      intel([{ id: 30, kind: 'combatShip', owner: 1, pos: { x: 0, y: 0 }, hp: 100, intelAgeTicks: 0 }]),
      1,
    );
    expect(own).toEqual([]);

    // Ein echter Feind (anderer owner) erzeugt jetzt genau einen Erstkontakt.
    const enemy = tracker.enemyContacts(
      intel([{ id: 31, kind: 'combatShip', owner: 2, pos: { x: 10, y: 10 }, hp: 80, intelAgeTicks: 0 }]),
      1,
    );
    expect(enemy).toHaveLength(1);
    expect(enemy[0]!.category).toBe('enemy-contact');
    expect(enemy[0]!.entityId).toBe(31);
  });

  it('reset() clears the diff base so the next first contact pings again (F-023)', () => {
    const tracker = new MarkerEventTracker();
    const e = intel([{ id: 40, kind: 'combatShip', owner: 2, pos: { x: 1, y: 1 }, hp: 90, intelAgeTicks: 0 }]);

    expect(tracker.enemyContacts(e, 1)).toHaveLength(1); // Erstkontakt
    expect(tracker.enemyContacts(e, 1)).toHaveLength(0); // schon bekannt → kein neuer Ping

    tracker.reset(); // In-Place-Match-Reset
    expect(tracker.enemyContacts(e, 1)).toHaveLength(1); // wieder Erstkontakt der neuen Runde
  });
});
