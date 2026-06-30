// server/sim/intel/intelStore.spec.ts
// Verifiziert C1/DIS-79 (Player-Intel-Store + feldweises LWW nach Absende-Tick):
//  - zwei Reports zur selben Entität: der mit höherem `timestamp` gewinnt feldweise;
//  - ein später eintreffender ALTER Report (kleinerer timestamp) überschreibt NICHTS;
//  - `posT` trägt den Tick der jüngsten Positionsmeldung (Age-Tracking);
//  - `eventType:'destroyed'` markiert die Existenz als beendet (sticky).
// Headless/deterministisch, kein PRNG. Tests injizieren einen EIGENEN Store, damit
// keine Modul-State-Kreuzkontamination entsteht; `resetIntel` deckt die Isolation ab.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type IntelStore,
  getPlayerIntel,
  ingestReport,
  ingestReportIntoStore,
  resetIntel,
} from './intelStore.js';
import type { Report } from '../systems/reports.js';

beforeEach(() => resetIntel());
afterEach(() => resetIntel());

const PLAYER = 1;
const ENTITY = 42;

/** Baut einen Report mit überschreibbaren Feldern (Defaults sind benign). */
function report(over: Partial<Report> & { timestamp: number }): Report {
  return {
    senderId: 7,
    entityId: ENTITY,
    pos: { x: 0, y: 0 },
    vel: { x: 0, y: 0 },
    heading: 0,
    hp: 100,
    eventType: 'update',
    // Statische Identität (F-011): reale Reports tragen sie immer; ohne sie legt der
    // Erst-Kontakt keinen Eintrag mehr an (Geist braucht Identität).
    kind: 'combatShip',
    owner: 2,
    team: 2,
    ...over,
  };
}

describe('ingestReport — feldweises LWW nach Absende-Tick', () => {
  it('Erst-Kontakt legt den Eintrag komplett aus dem Report an', () => {
    const store: IntelStore = new Map();
    ingestReport(store, PLAYER, report({ timestamp: 5, pos: { x: 10, y: 20 }, hp: 80 }));

    const entry = store.get(PLAYER)!.get(ENTITY)!;
    expect(entry.entityId).toBe(ENTITY);
    expect(entry.pos).toEqual({ x: 10, y: 20 });
    expect(entry.posT).toBe(5);
    expect(entry.hp).toBe(80);
    expect(entry.hpT).toBe(5);
    expect(entry.destroyed).toBe(false);
  });

  it('der Report mit höherem timestamp gewinnt feldweise', () => {
    const store: IntelStore = new Map();
    ingestReport(store, PLAYER, report({ timestamp: 5, pos: { x: 1, y: 1 }, hp: 100 }));
    // Neuerer Report (timestamp 10) → überschreibt Position und hp.
    ingestReport(store, PLAYER, report({ timestamp: 10, pos: { x: 9, y: 9 }, hp: 40 }));

    const entry = store.get(PLAYER)!.get(ENTITY)!;
    expect(entry.pos).toEqual({ x: 9, y: 9 });
    expect(entry.posT).toBe(10);
    expect(entry.hp).toBe(40);
    expect(entry.hpT).toBe(10);
  });

  it('ein später eintreffender ALTER Report überschreibt nichts', () => {
    const store: IntelStore = new Map();
    // Zuerst der NEUE Stand (timestamp 10).
    ingestReport(store, PLAYER, report({ timestamp: 10, pos: { x: 9, y: 9 }, hp: 40 }));
    // Danach trifft ein ALTER Report (timestamp 5) verspätet ein → darf NICHTS ändern.
    ingestReport(store, PLAYER, report({ timestamp: 5, pos: { x: 1, y: 1 }, hp: 100 }));

    const entry = store.get(PLAYER)!.get(ENTITY)!;
    expect(entry.pos).toEqual({ x: 9, y: 9 }); // unverändert
    expect(entry.posT).toBe(10);
    expect(entry.hp).toBe(40); // unverändert
    expect(entry.hpT).toBe(10);
  });

  it('gleicher timestamp überschreibt nicht (LWW ist strikt neuer)', () => {
    const store: IntelStore = new Map();
    ingestReport(store, PLAYER, report({ timestamp: 7, pos: { x: 2, y: 2 } }));
    ingestReport(store, PLAYER, report({ timestamp: 7, pos: { x: 8, y: 8 } }));

    const entry = store.get(PLAYER)!.get(ENTITY)!;
    expect(entry.pos).toEqual({ x: 2, y: 2 }); // erster Stand bleibt
    expect(entry.posT).toBe(7);
  });
});

describe('ingestReport — posT Age-Tracking', () => {
  it('posT trägt den Tick der jüngsten Positionsmeldung', () => {
    const store: IntelStore = new Map();
    ingestReport(store, PLAYER, report({ timestamp: 3, pos: { x: 0, y: 0 } }));
    ingestReport(store, PLAYER, report({ timestamp: 12, pos: { x: 5, y: 5 } }));
    ingestReport(store, PLAYER, report({ timestamp: 20, pos: { x: 7, y: 7 } }));

    const entry = store.get(PLAYER)!.get(ENTITY)!;
    expect(entry.posT).toBe(20); // jüngste Positionsmeldung
    expect(entry.pos).toEqual({ x: 7, y: 7 });
  });
});

describe('ingestReport — destroyed markiert Existenz beendet', () => {
  it('eventType destroyed setzt destroyed=true (sticky)', () => {
    const store: IntelStore = new Map();
    ingestReport(store, PLAYER, report({ timestamp: 5, eventType: 'contact' }));
    expect(store.get(PLAYER)!.get(ENTITY)!.destroyed).toBe(false);

    ingestReport(store, PLAYER, report({ timestamp: 8, eventType: 'destroyed', hp: 0 }));
    const entry = store.get(PLAYER)!.get(ENTITY)!;
    expect(entry.destroyed).toBe(true);
    expect(entry.destroyedT).toBe(8);
  });

  it('ein verspäteter ALTER Report hebt destroyed nicht auf', () => {
    const store: IntelStore = new Map();
    ingestReport(store, PLAYER, report({ timestamp: 8, eventType: 'destroyed', hp: 0 }));
    // Verspäteter alter update (timestamp 5) → darf destroyed NICHT zurücknehmen.
    ingestReport(store, PLAYER, report({ timestamp: 5, eventType: 'update', hp: 90 }));

    const entry = store.get(PLAYER)!.get(ENTITY)!;
    expect(entry.destroyed).toBe(true);
  });

  it('F-013: ein destroyed-Report überschreibt die zuletzt bekannte Position NICHT (kein Teleport auf 0,0)', () => {
    const store: IntelStore = new Map();
    ingestReport(store, PLAYER, report({ timestamp: 10, pos: { x: 42, y: 24 }, hp: 50, eventType: 'update' }));
    // Der destroyed-Report trägt {0,0} (Entity ist weg). Er ist zwar der NEUESTE, darf die
    // letzte bekannte Position aber NICHT per LWW clobbern — sonst „teleportiert" der Marker
    // auf die Kartenmitte. Die eigentliche Info trägt das destroyed-Flag.
    ingestReport(store, PLAYER, report({ timestamp: 11, pos: { x: 0, y: 0 }, hp: 0, eventType: 'destroyed' }));

    const entry = store.get(PLAYER)!.get(ENTITY)!;
    expect(entry.pos).toEqual({ x: 42, y: 24 }); // letzte bekannte Position erhalten
    expect(entry.posT).toBe(10); // NICHT auf 11 vorgerückt
    expect(entry.destroyed).toBe(true);
    expect(entry.destroyedT).toBe(11);
  });
});

describe('Modul-Store + resetIntel', () => {
  it('ingestReportIntoStore füllt den Modul-Store je Spieler; resetIntel leert ihn', () => {
    ingestReportIntoStore(PLAYER, report({ timestamp: 5, pos: { x: 4, y: 4 } }));
    expect(getPlayerIntel(PLAYER)!.get(ENTITY)!.pos).toEqual({ x: 4, y: 4 });

    resetIntel();
    expect(getPlayerIntel(PLAYER)).toBeUndefined();
  });
});
