// server/sim/systems/stationSwitch.spec.ts
// G1/DIS-87: Stationswechsel-Mechanik (Switch-Command via Netz, Command-Lock).
// Verifiziert den Erfolgspfad:
//  - ein switchStation-Command wird ERST nach Netz-Latenz wirksam: die Zielstation
//    ist die neue aktive Station ab `arrivalTick`, NICHT sofort,
//  - während des Transits gilt eine Befehls-Sperre (Command-Lock): NEUE Befehle des
//    Spielers werden gesperrt, der Wechsel selbst aber vollzogen,
//  - bei Ankunft wird der Lock aufgehoben und folgende Befehle greifen wieder.
//
// Treibt die echte Pipeline (runTick) — kein paralleler Pfad. Wissens-Migration
// (G3/DIS-89) ist NICHT Teil dieses Tickets.
//
// G2/DIS-88 (Failure-Handling, weiter unten): wird die Zielstation VOR Ankunft des
// Switch-Commands zerstört, schlägt der Wechsel STILL fehl — die alte Station bleibt
// aktiv, der Command-Lock wird gelöst, und ein VERZÖGERTER Fehler-Report (nack) wird
// eingeplant (arrivalTick > Fehlschlag-Tick), NICHT sofort zugestellt.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWorld, addEntity, removeEntity } from '../world.js';
import { runTick } from '../pipeline.js';
import {
  computeArrival,
  deliverPayload,
  drainCommandFailures,
  resetCommandIntake,
  schedule,
  type Command,
  type ScheduledMessage,
} from '../commands.js';
import {
  getPlayerIntel,
  ingestReportIntoStore,
  resetIntel,
} from '../intel/intelStore.js';
import { resetReports, type Report } from './reports.js';
import { arriveSwitch, beginSwitch } from './stationSwitch.js';
import type { EntityId, Station, WorldState } from '../types.js';

beforeEach(() => {
  resetCommandIntake();
  resetIntel();
  resetReports();
});
afterEach(() => {
  resetCommandIntake();
  resetIntel();
  resetReports();
});

/** Fügt eine Station eines Owners hinzu und gibt ihre Id zurück. */
function addStation(w: WorldState, owner: number, x: number, y: number, iron = 0): number {
  return addEntity(w, {
    kind: 'station',
    pos: { x, y },
    vel: { x: 0, y: 0 },
    owner,
    team: owner,
    hp: 1000,
    maxHp: 1000,
    store: { iron },
    queue: [],
  } as Omit<Station, 'id'>);
}

function station(w: WorldState, id: number): Station {
  const e = w.entities.get(id);
  if (!e || e.kind !== 'station') throw new Error('not a station');
  return e;
}

/** Switch-Zustand eines Spielers (öffentliches, serialisiertes WorldState-Feld). */
function switchState(w: WorldState, player: number) {
  return w.stationSwitch.get(player);
}

describe('Stationswechsel (switchStation, G1/DIS-87)', () => {
  it('wird erst nach Netz-Latenz wirksam: Zielstation aktiv ab arrivalTick, nicht sofort', () => {
    const w = createWorld(1);
    w.players = [{ id: 1, team: 1 }];
    // Default-aktive Station = kleinste Id (homeStation); weit entfernte Zielstation.
    const home = addStation(w, 1, 0, 0);
    const target = addStation(w, 1, 5000, 0);
    expect(home).toBeLessThan(target);

    const sendTick = w.tick; // 0
    const cmd: Command = { type: 'switchStation', player: 1, to: target, sendTick, version: 1 };
    const arrival = computeArrival(w, sendTick, cmd);
    // Latenz muss echt sein (nicht sofort) — sonst testet der Fall nichts.
    expect(arrival).toBeGreaterThan(sendTick);

    w.commands.push(cmd);

    // Tick 0: Command wird eingeplant; der Wechsel ist nun PENDING (unterwegs),
    // aber NICHT vollzogen — keine aktive Station gesetzt.
    runTick(w); // verarbeitet tick 0, danach w.tick = 1
    const after0 = switchState(w, 1);
    expect(after0?.pending).not.toBeNull();
    expect(after0?.pending?.to).toBe(target);
    expect(after0?.pending?.arrivalTick).toBe(arrival);
    expect(after0?.active).toBeNull(); // noch NICHT aktiv

    // Bis kurz VOR arrival: weiterhin pending, weiterhin nicht aktiv.
    while (w.tick < arrival) {
      const before = switchState(w, 1);
      expect(before?.active).toBeNull();
      expect(before?.pending).not.toBeNull();
      runTick(w);
    }

    // Im Tick == arrival wird die Nachricht zugestellt → Zielstation aktiv, Lock weg.
    expect(w.tick).toBe(arrival);
    runTick(w);
    const done = switchState(w, 1);
    expect(done?.active).toBe(target); // Zielstation ist neue aktive Station
    expect(done?.pending).toBeNull(); // Lock aufgehoben
  });

  it('command-lock: während des Transits werden neue Befehle des Spielers gesperrt', () => {
    const w = createWorld(1);
    w.players = [{ id: 1, team: 1 }];
    const home = addStation(w, 1, 0, 0, /*iron*/ 1000);
    const target = addStation(w, 1, 5000, 0);

    const cmd: Command = { type: 'switchStation', player: 1, to: target, sendTick: 0, version: 1 };
    const arrival = computeArrival(w, 0, cmd);
    expect(arrival).toBeGreaterThan(1); // genug Transit-Ticks für einen Lock-Test

    w.commands.push(cmd);
    runTick(w); // Switch eingeplant → pending/Lock aktiv
    expect(switchState(w, 1)?.pending).not.toBeNull();

    // Während des Transits einen build-Command des Spielers absetzen — MUSS gesperrt
    // werden (kein neuer Eintrag in der Build-Queue der Heimatstation, kein Eisenabzug).
    const ironBefore = station(w, home).store.iron;
    w.commands.push({
      type: 'build',
      player: 1,
      station: home,
      unit: 'miningDrone',
      sendTick: w.tick,
      version: 1,
    });
    runTick(w);

    expect(station(w, home).queue.length).toBe(0); // gesperrt → nichts eingereiht
    expect(station(w, home).store.iron).toBe(ironBefore); // kein Eisenabzug

    // Nach Ankunft ist der Lock aufgehoben; ein build danach greift wieder.
    while (w.tick <= arrival) runTick(w);
    expect(switchState(w, 1)?.pending).toBeNull();
    expect(switchState(w, 1)?.active).toBe(target);

    // Nachweis, dass der Lock weg ist: an der (mit Eisen ausgestatteten)
    // Heimatstation bauen — der Command wird nun wieder eingeplant statt gesperrt.
    const build2: Command = {
      type: 'build',
      player: 1,
      station: home,
      unit: 'miningDrone',
      sendTick: w.tick,
      version: 3,
    };
    const buildArrival = computeArrival(w, w.tick, build2);
    w.commands.push(build2);
    // Build-Command bis zur Zustellung durchlaufen lassen.
    while (w.tick <= buildArrival) runTick(w);
    expect(station(w, home).queue.length).toBe(1); // nach dem Lock wieder baubar
  });
});

describe('Stationswechsel — LWW-Discard löst den Command-Lock (F-007)', () => {
  it('ein durch den LWW-Guard verworfener switchStation-Command löst den Lock dennoch (kein Dauer-Lock)', () => {
    const w = createWorld(1);
    w.players = [{ id: 1, team: 1 }];
    const home = addStation(w, 1, 0, 0, /*iron*/ 1000);
    const target = addStation(w, 1, 5000, 0);
    expect(home).toBeLessThan(target);

    // 1) Erster Wechsel zu `target` mit hoher Version → wird angewandt und setzt
    //    lastAppliedVersion[1:target] = 5; der Lock ist danach gelöst.
    const first: Command = { type: 'switchStation', player: 1, to: target, sendTick: 0, version: 5 };
    const firstArrival = computeArrival(w, 0, first);
    w.commands.push(first);
    while (w.tick <= firstArrival) runTick(w);
    expect(switchState(w, 1)?.active).toBe(target);
    expect(switchState(w, 1)?.pending).toBeNull();

    // 2) Ein VERALTETER Wechsel zum selben Ziel (niedrigere Version) trifft ein: am
    //    Intake (nicht gesperrt) setzt `beginSwitch` den Lock erneut, doch bei Ankunft
    //    verwirft ihn der LWW-Guard (version 2 <= 5). Ohne den F-007-Fix bliebe der
    //    Lock für immer stehen (arriveSwitch läuft nur über den nicht-verworfenen Pfad).
    const stale: Command = { type: 'switchStation', player: 1, to: target, sendTick: w.tick, version: 2 };
    const staleArrival = computeArrival(w, w.tick, stale);
    w.commands.push(stale);
    runTick(w); // Intake: beginSwitch → pending/Lock aktiv
    expect(switchState(w, 1)?.pending).not.toBeNull();

    while (w.tick <= staleArrival) runTick(w); // Ankunft → LWW-Discard → Lock-Release (F-007)
    expect(switchState(w, 1)?.pending).toBeNull(); // Lock gelöst trotz verworfenem Command

    // Nachweis, dass der Spieler NICHT mehr befehlsgesperrt ist: ein build greift wieder.
    const build: Command = {
      type: 'build', player: 1, station: home, unit: 'miningDrone', sendTick: w.tick, version: 1,
    };
    const buildArrival = computeArrival(w, w.tick, build);
    w.commands.push(build);
    while (w.tick <= buildArrival) runTick(w);
    expect(station(w, home).queue.length).toBe(1);
  });

  it('ein verworfener Switch zu Ziel A räumt einen frischen, laufenden Switch zu Ziel B NICHT ab', () => {
    // Schützt den Ziel-Abgleich in releaseSwitchIfPending: ein alter, verworfener
    // Befehl zu A darf den Lock eines zwischenzeitlich gestarteten Wechsels zu B nicht lösen.
    const w = createWorld(1);
    w.players = [{ id: 1, team: 1 }];
    const home = addStation(w, 1, 0, 0);
    const targetA = addStation(w, 1, 5000, 0);
    const targetB = addStation(w, 1, 0, 5000);

    // lastAppliedVersion[1:targetA] = 9 setzen (erster, angewandter Wechsel zu A).
    const toA: Command = { type: 'switchStation', player: 1, to: targetA, sendTick: 0, version: 9 };
    const aArrival = computeArrival(w, 0, toA);
    w.commands.push(toA);
    while (w.tick <= aArrival) runTick(w);
    expect(switchState(w, 1)?.active).toBe(targetA);

    // Direkt eine verworfene (alte) A-Nachricht zustellen, während ein frischer
    // Wechsel zu B läuft: B-Lock manuell setzen, dann das alte A-nack/-command liefern.
    beginSwitch(w, 1, targetB, /*arrivalTick*/ w.tick + 50);
    expect(switchState(w, 1)?.pending?.to).toBe(targetB);
    // Eine alte, verworfene A-Nachricht direkt zustellen (version 1 <= 9 → LWW-Discard).
    deliverPayload(w, {
      kind: 'command',
      command: { type: 'switchStation', player: 1, to: targetA, sendTick: w.tick, version: 1 },
    });

    // Der laufende B-Wechsel bleibt intakt (Lock NICHT fälschlich gelöst).
    expect(switchState(w, 1)?.pending?.to).toBe(targetB);
  });
});

describe('Stationswechsel — Failure-Handling (Ziel zerstört, G2/DIS-88)', () => {
  /** Zählt die aktuell in der messageQueue liegenden nack-Payloads. */
  function pendingNackCount(w: WorldState): number {
    return w.messageQueue.filter((m) => m.payload.kind === 'nack').length;
  }

  it('Ziel vor Ankunft zerstört → alte Station bleibt aktiv und der Lock wird gelöst', () => {
    const w = createWorld(1);
    w.players = [{ id: 1, team: 1 }];
    const home = addStation(w, 1, 0, 0);
    const target = addStation(w, 1, 5000, 0);
    expect(home).toBeLessThan(target);

    const cmd: Command = { type: 'switchStation', player: 1, to: target, sendTick: 0, version: 1 };
    const arrival = computeArrival(w, 0, cmd);
    expect(arrival).toBeGreaterThan(1); // echte Transitzeit, damit die Zerstörung dazwischenpasst

    w.commands.push(cmd);
    runTick(w); // Switch eingeplant → pending/Lock aktiv, noch NICHT aktiv
    const afterSend = switchState(w, 1);
    expect(afterSend?.pending).not.toBeNull();
    expect(afterSend?.active).toBeNull();

    // Zielstation MITTEN im Transit (vor Ankunft) zerstören.
    expect(w.tick).toBeLessThan(arrival);
    removeEntity(w, target);
    expect(w.entities.has(target)).toBe(false);

    // Bis inkl. Ankunft durchlaufen lassen — der Switch kommt an, findet das Ziel
    // aber nicht mehr → still fehlschlagen.
    while (w.tick <= arrival) runTick(w);

    const done = switchState(w, 1);
    // Alte Station bleibt aktiv: es wurde KEINE neue aktive Station gesetzt
    // (active bleibt null → Default-Auflösung = home). NICHT auf das zerstörte Ziel.
    expect(done?.active).not.toBe(target);
    expect(done?.active).toBeNull();
    // Lock gelöst (kein Dauer-Lock).
    expect(done?.pending).toBeNull();
  });

  it('Fehlschlag plant einen VERZÖGERTEN Fehler-Report ein (arrivalTick > Fehlschlag-Tick), nicht sofort', () => {
    const w = createWorld(1);
    w.players = [{ id: 1, team: 1 }];
    const home = addStation(w, 1, 0, 0);
    const target = addStation(w, 1, 5000, 0);
    expect(home).toBeLessThan(target);

    const cmd: Command = { type: 'switchStation', player: 1, to: target, sendTick: 0, version: 1 };
    const arrival = computeArrival(w, 0, cmd);

    w.commands.push(cmd);
    runTick(w); // Switch eingeplant
    removeEntity(w, target); // Ziel vor Ankunft zerstören

    // Bis KURZ vor Ankunft: noch kein Fehlschlag, also kein nack eingeplant.
    while (w.tick < arrival) runTick(w);
    expect(pendingNackCount(w)).toBe(0);
    expect(drainCommandFailures()).toHaveLength(0);

    // Der Tick, in dem der Switch ankommt und fehlschlägt.
    expect(w.tick).toBe(arrival);
    const failTick = w.tick;
    runTick(w); // verarbeitet Ankunft → Fehlschlag → verzögerten Report einplanen

    // Im Fehlschlag-Tick wurde der Report NICHT sofort zugestellt: er liegt als
    // nack in der Queue mit arrivalTick STRIKT nach dem Fehlschlag-Tick.
    const queuedNacks = w.messageQueue.filter((m) => m.payload.kind === 'nack');
    expect(queuedNacks).toHaveLength(1);
    expect(queuedNacks[0]!.arrivalTick).toBeGreaterThan(failTick);
    // Und es wurde im Fehlschlag-Tick KEINE CommandFailure ausgeliefert (nicht instant).
    expect(drainCommandFailures()).toHaveLength(0);

    // Erst beim Eintreffen des verzögerten Reports wird die dezente Warnung
    // (CommandFailure) an den befehlenden Spieler zugestellt.
    const reportArrival = queuedNacks[0]!.arrivalTick;
    while (w.tick <= reportArrival) runTick(w);
    const failures = drainCommandFailures();
    expect(failures).toHaveLength(1);
    expect(failures[0]!.player).toBe(1); // Adressat = befehlender Spieler
    expect(failures[0]!.target).toBe(target); // Kontext = ursprüngliches (zerstörtes) Ziel
  });
});

describe('Stationswechsel — Wissens-Migration (G3/DIS-89)', () => {
  /** Fügt eine combatShip-Beobachtereinheit hinzu (Comms-Endpunkt). */
  function addShip(w: WorldState, owner: number, x: number, y: number, team = owner): number {
    return addEntity(w, {
      kind: 'combatShip',
      pos: { x, y },
      vel: { x: 0, y: 0 },
      owner,
      team,
      hp: 120,
      speed: 2,
      sensorRadius: 200,
      weapon: { range: 80, damage: 8, fireRateTicks: 30, cooldownTicks: 0 },
      moveTarget: null,
    });
  }

  /** Baut einen minimalen Report eines Senders über eine beobachtete Entität. */
  function report(senderId: EntityId, entityId: EntityId, timestamp: number): Report {
    return {
      senderId,
      timestamp,
      entityId,
      pos: { x: 1, y: 2 },
      vel: { x: 0, y: 0 },
      heading: 0,
      hp: 100,
      eventType: 'contact',
      // Statische Identität (F-011): der beobachtete Feind ist ein Schiff (Owner/Team 2).
      kind: 'combatShip',
      owner: 2,
      team: 2,
    };
  }

  /** Alle report-Nachrichten der Queue mit ihrer Routing-Senke `dest`. */
  function queuedReports(w: WorldState): { msg: ScheduledMessage; report: Report }[] {
    return w.messageQueue
      .filter((m) => m.payload.kind === 'report')
      .map((m) => ({ msg: m, report: (m.payload as { kind: 'report'; report: Report }).report }));
  }

  it('nach einem Wechsel bleibt der bisherige Intel des Spielers erhalten (Store zieht mit)', () => {
    const w = createWorld(1);
    w.players = [{ id: 1, team: 1 }];
    const home = addStation(w, 1, 0, 0);
    const target = addStation(w, 1, 5000, 0);
    // Feind WEIT außerhalb jeder Stations-Sensorreichweite (~300) platzieren, damit
    // kein live erzeugter Report den geseedeten Intel-Stand überschreibt — der Test
    // prüft die PERSISTENZ des bestehenden Wissens über den Wechsel hinweg.
    const enemy = addShip(w, 2, 0, 1500, 2);
    expect(home).toBeLessThan(target);

    // Der Spieler hat bereits Wissen über eine Feind-Einheit (zugestellter Report).
    ingestReportIntoStore(1, report(enemy, enemy, 3));
    const before = getPlayerIntel(1);
    expect(before?.get(enemy)?.pos).toEqual({ x: 1, y: 2 });

    // Wechsel auf `target` einleiten und mit voller Latenz zustellen lassen.
    const cmd: Command = { type: 'switchStation', player: 1, to: target, sendTick: 0, version: 1 };
    const arrival = computeArrival(w, 0, cmd);
    w.commands.push(cmd);
    runTick(w);
    while (w.tick <= arrival) runTick(w);
    expect(switchState(w, 1)?.active).toBe(target); // Wechsel vollzogen

    // Der per-Spieler Intel-Store ist UNVERÄNDERT vorhanden — das Wissen zog mit,
    // wurde durch den Wechsel NICHT zurückgesetzt.
    const after = getPlayerIntel(1);
    expect(after).toBe(before); // identische Map-Instanz (nicht neu angelegt)
    expect(after?.get(enemy)?.pos).toEqual({ x: 1, y: 2 });
    expect(after?.get(enemy)?.posT).toBe(3);
  });

  it('ein noch zur ALTEN aktiven Station laufender Report wird auf die NEUE umgeroutet', () => {
    const w = createWorld(1);
    w.players = [{ id: 1, team: 1 }];
    const home = addStation(w, 1, 0, 0); // Default-aktive Station (kleinste Id)
    const target = addStation(w, 1, 1500, 0);
    const observer = addShip(w, 1, 50, 0); // eigene meldende Einheit (Owner 1)
    const enemy = addShip(w, 2, 80, 0, 2);
    expect(home).toBeLessThan(target);

    // Ein Wechsel ist unterwegs (pending) …
    beginSwitch(w, 1, target, /*arrivalTick*/ 100);

    // … und ein Report dieses Spielers ist noch zur ALTEN aktiven Station (home)
    // unterwegs: terminal an `home` gerichtet (nextHop === dest === home).
    const msg = schedule(w, { kind: 'report', report: report(observer, enemy, w.tick) }, w.tick + 5);
    msg.from = observer;
    msg.dest = home;
    msg.nextHop = home;
    msg.lastHop = observer;
    msg.hopCount = 1;

    expect(queuedReports(w).every((r) => r.msg.dest === home)).toBe(true);

    // Wechsel kommt an → Erfolgspfad. Die nachlaufenden Reports zur alten Station
    // werden auf die neue aktive Station (target) umgeroutet.
    arriveSwitch(w, 1, target);
    expect(switchState(w, 1)?.active).toBe(target);

    const after = queuedReports(w);
    expect(after).toHaveLength(1);
    expect(after[0]!.msg.dest).toBe(target); // Senke auf die NEUE Station umgeroutet
    expect(after[0]!.msg.dest).not.toBe(home);
  });

  it('ein während der Wechselphase abgesendeter Report wird nach Abschluss an der NEUEN aktiven Station zugestellt', () => {
    const w = createWorld(1);
    w.players = [{ id: 1, team: 1 }];
    // Alte aktive Station (home), neue Zielstation (target) und ein Beobachter mit
    // Feind in Sicht — der reportSystem erzeugt während der Wechselphase Reports zur
    // (alten) aktiven Station. Nach Abschluss müssen sie die NEUE Station erreichen.
    const home = addStation(w, 1, 0, 0);
    const target = addStation(w, 1, 800, 0);
    addShip(w, 1, 100, 0); // eigener Beobachter (Owner 1), sieht den Feind
    const enemy = addShip(w, 2, 180, 0, 2); // Feind in Sensor-Reichweite
    expect(home).toBeLessThan(target);

    // Switch absetzen; währenddessen produziert reportSystem laufend Reports.
    const cmd: Command = { type: 'switchStation', player: 1, to: target, sendTick: 0, version: 1 };
    const arrival = computeArrival(w, 0, cmd);
    expect(arrival).toBeGreaterThan(1); // echte Transitzeit, in der Reports entstehen
    w.commands.push(cmd);

    // Bis inkl. Ankunft des Switch ticken: Reports entstehen währenddessen, der
    // Wechsel wird vollzogen und nachlaufende Reports werden umgeroutet.
    while (w.tick <= arrival) runTick(w);
    expect(switchState(w, 1)?.active).toBe(target);

    // LOAD-BEARING-Assertion dieses Tests (F-001): KEINE noch zur alten Station (home)
    // gerichteten Report-Nachrichten mehr — alle wurden auf die neue aktive Station
    // (target) migriert. Diese Zeile beweist das eigentliche Reroute-Verhalten.
    // (Das präzise dest-Flip home→target ist zusätzlich im dedizierten Reroute-Unit-Test
    // oben — „… wird auf die NEUE umgeroutet" — direkt verankert.)
    const stillToHome = queuedReports(w).filter((r) => r.msg.dest === home);
    expect(stillToHome).toHaveLength(0);

    // End-to-End-SMOKE-Check: weiter ticken, bis Intel über den Feind im Store ist.
    // Hinweis (F-001): Diese Assertion ist bewusst nur ein End-to-End-Lebenszeichen —
    // der per-Spieler Intel-Store wird über die Wechselphase hinweg gespeist (alte
    // Station während des Transits ODER neue Station nach Abschluss; beide Wege sind
    // korrekt, da der Store am Spieler hängt). Den spezifischen Reroute-Nachweis liefert
    // die Load-Bearing-Assertion oben, nicht diese Zeile.
    const horizon = w.tick + 200;
    while (w.tick < horizon && getPlayerIntel(1)?.get(enemy) === undefined) runTick(w);
    expect(getPlayerIntel(1)?.get(enemy)).toBeDefined();
  });
});
