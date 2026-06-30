// server/sim/comms/routing.spec.ts
// Verifiziert DIS-75 (On-demand Dijkstra + Hop-Delivery, KB DIS-A-36 §Routing):
//  - dijkstra liefert für ein bekanntes Mini-Netz den kostenminimalen Pfad und
//    bricht Gleichstände stabil nach Knoten-ID (kleinste gewinnt),
//  - nur Backbone-Knoten dürfen ZWISCHEN-Hop sein (Endpunkte nur Quelle/Senke),
//  - eine über mehrere Backbone-Hops gesendete Nachricht wird erst nach der SUMME
//    der Hop-Kosten zugestellt (nicht instant).
//
// Alle Koordinaten liegen INNERHALB der Arena (|pos| <= MAP.R = 2000), damit die
// harte Arena-Wand (movementSystem-Clamp, DIS-37) die Knotenpositionen nicht
// verschiebt. Headless/deterministisch: keine Pixi/Colyseus/DOM-Abhängigkeit,
// kein PRNG.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWorld, addEntity } from '../world.js';
import { STATS } from '../config.js';
import { runTick } from '../pipeline.js';
import { resetCommandIntake, drainCommandFailures } from '../commands.js';
import type { CombatShip, EntityId, WorldState } from '../types.js';
import { dijkstra, routeNextHop, sendRouted } from './routing.js';
import { edgeCost, deriveNodes } from './network.js';
import { removeEntity } from '../world.js';
import type { ScheduledMessage } from '../commands.js';
import { COMMS_CONFIG } from '../config.js';

beforeEach(() => {
  resetCommandIntake();
});
afterEach(() => {
  resetCommandIntake();
});

/** Fügt eine Station (Backbone-Knoten) bei (x,y) hinzu, gibt ihre Id zurück. */
function addStation(w: WorldState, x: number, y: number): EntityId {
  return addEntity(w, {
    kind: 'station',
    pos: { x, y },
    vel: { x: 0, y: 0 },
    owner: 1,
    team: 1,
    hp: STATS.station.hp,
    maxHp: STATS.station.maxHp,
    store: { iron: 0 },
    queue: [],
  });
}

/** Fügt ein CombatShip (Endpunkt-Knoten) bei (x,y) hinzu, gibt seine Id zurück. */
function addShip(w: WorldState, x: number, y: number): EntityId {
  return addEntity(w, {
    kind: 'combatShip',
    pos: { x, y },
    vel: { x: 0, y: 0 },
    owner: 1,
    team: 1,
    hp: STATS.combatShip.hp,
    speed: STATS.combatShip.speed,
    sensorRadius: STATS.combatShip.sensorRadius,
    weapon: { ...STATS.combatShip.weapon },
    moveTarget: null,
  });
}

/** Summe der edgeCost-Kanten entlang eines Knotenpfades. */
function pathCost(w: WorldState, path: EntityId[]): number {
  const byId = new Map(deriveNodes(w).map((n) => [n.id, n] as const));
  let total = 0;
  for (let i = 0; i + 1 < path.length; i++) {
    total += edgeCost(byId.get(path[i]!)!, byId.get(path[i + 1]!)!);
  }
  return total;
}

describe('dijkstra — kostenminimaler Pfad', () => {
  it('wählt den günstigeren Hop-Pfad über das Backbone statt des teuren Direktlinks', () => {
    // Linie innerhalb der Arena: ship(-1500) — A(-500) — B(500) — ship(1500).
    // Direktlink Endpunkt→Endpunkt: 3000 · 2.0 → teuer (60).
    // Pfad über Stationen-Backbone: 2.0-Enden + 1.0-Mitte → günstiger (50).
    const w = createWorld(1);
    const src = addShip(w, -1500, 0); // id 1
    const a = addStation(w, -500, 0); // id 2
    const b = addStation(w, 500, 0); // id 3
    const dst = addShip(w, 1500, 0); // id 4

    const path = dijkstra(w, src, dst);
    expect(path).toEqual([src, a, b, dst]);

    const byId = new Map(deriveNodes(w).map((n) => [n.id, n] as const));
    const direct = edgeCost(byId.get(src)!, byId.get(dst)!);
    expect(pathCost(w, path!)).toBeLessThan(direct);
  });

  it('nutzt Endpunkte NICHT als Zwischen-Hop (nur Quelle/Senke)', () => {
    // Ein zusätzliches Schiff (Endpunkt) liegt günstig auf der Linie, darf aber
    // keinen Durchgangsverkehr tragen — der Pfad muss über das Backbone laufen.
    const w = createWorld(2);
    const src = addStation(w, -1000, 0); // id 1 backbone
    const midShip = addShip(w, 0, 0); // id 2 endpoint (darf nicht durchleiten)
    const midStation = addStation(w, 0, 50); // id 3 backbone
    const dst = addStation(w, 1000, 0); // id 4 backbone

    const path = dijkstra(w, src, dst)!;
    expect(path[0]).toBe(src);
    expect(path[path.length - 1]).toBe(dst);
    // Kein Endpunkt-Knoten ist Zwischen-Hop.
    expect(path).not.toContain(midShip);
    void midStation;
  });

  it('bricht Distanz-Gleichstände stabil nach Knoten-ID (kleinste gewinnt)', () => {
    // Zwei spiegelsymmetrische Backbone-Erst-Hops (A1 über, A2 unter der Linie)
    // ergeben exakt dieselben Pfadkosten src→Ai→B→dst. Der stabile Tie-Break muss
    // den mit der kleineren EntityId (A1) wählen — reproduzierbar, ohne PRNG.
    const w = createWorld(3);
    const src = addShip(w, -1500, 0); // id 1 (Endpunkt-Quelle)
    const a1 = addStation(w, -500, 400); // id 2 (Backbone, über)
    const a2 = addStation(w, -500, -400); // id 3 (Backbone, unter — Spiegel von a1)
    const b = addStation(w, 500, 0); // id 4 (Backbone)
    const dst = addShip(w, 1500, 0); // id 5 (Endpunkt-Senke)

    // Beide Erst-Hops sind kostengleich.
    expect(pathCost(w, [src, a1, b, dst])).toBe(pathCost(w, [src, a2, b, dst]));

    const path = dijkstra(w, src, dst)!;
    // Tie → der kleinere Knoten (a1 = id 2) gewinnt.
    expect(path).toEqual([src, a1, b, dst]);
    void a2;

    // Deterministisch: wiederholte Aufrufe liefern denselben Pfad.
    expect(dijkstra(w, src, dst)).toEqual([src, a1, b, dst]);
  });

  it('liefert den trivialen Pfad [from] bei from === to', () => {
    const w = createWorld(4);
    const s = addStation(w, 0, 0);
    expect(dijkstra(w, s, s)).toEqual([s]);
  });
});

describe('routeNextHop — Send-Event-Entscheidung', () => {
  it('terminiert nur den ERSTEN Hop mit dessen edgeCost', () => {
    const w = createWorld(5);
    const src = addShip(w, -1500, 0); // id 1
    const a = addStation(w, -500, 0); // id 2
    const b = addStation(w, 500, 0); // id 3
    const dst = addShip(w, 1500, 0); // id 4

    const hop = routeNextHop(w, src, dst)!;
    expect(hop.nextHop).toBe(a);
    expect(hop.delivers).toBe(false);
    const byId = new Map(deriveNodes(w).map((n) => [n.id, n] as const));
    expect(hop.cost).toBe(edgeCost(byId.get(src)!, byId.get(a)!));
    expect(Number.isInteger(hop.cost)).toBe(true);
  });
});

describe('Hop-Delivery — Onward-Routing über messageQueueSystem (Schritt 6)', () => {
  it('stellt eine Multi-Hop-Nachricht erst nach der SUMME der Hop-Kosten zu (nicht instant)', () => {
    // Netz: ship(src) — A — B — ship(dst). Wir senden ein move-Command an das
    // steuerbare Schiff am Ziel und beobachten, wann moveTarget wirksam wird.
    const w = createWorld(6);
    const src = addShip(w, -1500, 0); // id 1 (Quelle)
    const a = addStation(w, -500, 0); // id 2
    const b = addStation(w, 500, 0); // id 3
    const dst = addShip(w, 1500, 0); // id 4 (Senke = gesteuertes Schiff)

    const path = dijkstra(w, src, dst)!;
    expect(path).toEqual([src, a, b, dst]);
    const totalCost = pathCost(w, path);
    expect(totalCost).toBeGreaterThan(1); // echt mehrstufig, nicht instant

    // Move-Command als geroutete Nachricht ab `src` an die Senke `dst` senden.
    const sent = sendRouted(w, src, dst, {
      kind: 'command',
      command: {
        type: 'move',
        player: 1,
        entity: dst,
        to: { x: 1400, y: 0 }, // innerhalb der Arena, nahe dst → keine Eigenbewegung relevant
        sendTick: w.tick,
        version: 1,
      },
    });
    expect(sent).toBe(true);

    const ship = () => w.entities.get(dst) as CombatShip;
    const startTick = w.tick;

    // Vor Ablauf der Gesamtlatenz darf das Command NICHT wirksam sein.
    for (let t = 0; t < totalCost; t++) {
      runTick(w);
      expect(ship().moveTarget).toBeNull();
    }
    // Beim Tick startTick+totalCost stellt Schritt 1 (drainDue/deliverPayload) zu.
    runTick(w);
    expect(w.tick).toBe(startTick + totalCost + 1);
    expect(ship().moveTarget).toEqual({ x: 1400, y: 0 });

    // Nach Zustellung sind keine COMMAND-Hop-Einträge mehr unterwegs. (Seit DIS-76
    // speist die erfolgreiche Zustellung ein Ack zurück ein — das darf hier noch in
    // der Queue routen; verwaiste Command-Hops dürfen es nicht.)
    expect(w.messageQueue.some((m) => m.payload.kind === 'command')).toBe(false);
  });

  it('eine geroutete Nachricht wird durch Schritt 1 NICHT vorzeitig zugestellt', () => {
    // Solange die Nachricht unterwegs ist (nextHop != dest), darf der Command-
    // Intake (drainDue) sie nicht abräumen.
    const w = createWorld(7);
    const src = addShip(w, -1500, 0);
    const a = addStation(w, -500, 0);
    const b = addStation(w, 500, 0);
    const dst = addShip(w, 1500, 0);
    void a;
    void b;

    sendRouted(w, src, dst, {
      kind: 'command',
      command: {
        type: 'move',
        player: 1,
        entity: dst,
        to: { x: 1400, y: 0 },
        sendTick: w.tick,
        version: 1,
      },
    });

    // Direkt nach dem Send liegt genau ein (unterwegs befindlicher) Eintrag vor.
    expect(w.messageQueue.length).toBe(1);
    expect(w.messageQueue[0]!.nextHop).not.toBe(dst);

    // Ein einzelner Tick stellt nicht instant zu.
    runTick(w);
    expect((w.entities.get(dst) as CombatShip).moveTarget).toBeNull();
  });
});

// --- DIS-76 (A3): Verlust / MAX_HOPS-Guard / Ack-Nack ------------------------

/** Ob ein Queue-Eintrag eine Ack/Nack-Payload des angegebenen kind trägt. */
function signalEntries(
  w: WorldState,
  kind: 'ack' | 'nack',
): ScheduledMessage[] {
  return w.messageQueue.filter((m) => m.payload.kind === kind);
}

/** Führt Ticks aus, bis `pred(w)` wahr ist oder `maxTicks` erreicht sind. */
function runUntil(w: WorldState, pred: (w: WorldState) => boolean, maxTicks = 500): boolean {
  for (let t = 0; t < maxTicks; t++) {
    if (pred(w)) return true;
    runTick(w);
  }
  return pred(w);
}

describe('DIS-76 — Topologie-Verlust + Nack', () => {
  it('stellt NICHT zu und erzeugt ein Nack, wenn der nextHop-Knoten vor Ankunft entfernt wird', () => {
    // Netz: ship(src) — A — B — ship(dst). Wir lassen die Nachricht bis zum Hop
    // A→B laufen (lastHop = A, ein noch existenter Backbone-Anker), entfernen DANN
    // B und beobachten: keine Zustellung + ein Nack zurück zum Sender (A→src).
    const w = createWorld(10);
    const src = addShip(w, -1500, 0); // id 1
    const a = addStation(w, -500, 0); // id 2
    const b = addStation(w, 500, 0); // id 3
    const dst = addShip(w, 1500, 0); // id 4

    sendRouted(w, src, dst, {
      kind: 'command',
      command: {
        type: 'move',
        player: 1,
        entity: dst,
        to: { x: 1400, y: 0 },
        sendTick: w.tick,
        version: 1,
      },
    });

    // Bis die Nachricht auf dem Hop A→B unterwegs ist (lastHop === A, nextHop === B).
    const onHopAtoB = (ww: WorldState): boolean =>
      ww.messageQueue.some(
        (m) => m.payload.kind === 'command' && m.lastHop === a && m.nextHop === b,
      );
    expect(runUntil(w, onHopAtoB)).toBe(true);

    // B (der aktuelle nextHop) wird vor seiner Ankunft zerstört.
    expect(removeEntity(w, b)).toBe(true);

    // Lauf bis ein Nack-Eintrag auftaucht ODER die Command-Nachricht weg ist.
    const nackOrGone = (ww: WorldState): boolean =>
      signalEntries(ww, 'nack').length > 0 ||
      !ww.messageQueue.some((m) => m.payload.kind === 'command');
    expect(runUntil(w, nackOrGone)).toBe(true);

    // Das move-Command wurde NIE zugestellt (Verlust): moveTarget bleibt null.
    expect((w.entities.get(dst) as CombatShip).moveTarget).toBeNull();
    expect(w.messageQueue.some((m) => m.payload.kind === 'command')).toBe(false);

    // Ein Nack vom Ausfallpunkt (A) zurück zum Sender (src) wurde erzeugt.
    const sawNack = runUntil(
      w,
      (ww) =>
        signalEntries(ww, 'nack').some(
          (m) =>
            m.payload.kind === 'nack' &&
            m.payload.signal.origFrom === src &&
            m.payload.signal.atNode === a,
        ),
      50,
    );
    expect(sawNack).toBe(true);
  });

  it('Erst-Hop-Verlust ohne Pfad zurück bleibt stiller Timeout (kein Nack)', () => {
    // Netz: ship(src) — A — B — ship(dst). Erster Hop nextHop = A (Backbone-Pfad
    // schlägt Direktlink). Wird A (der erste nextHop) entfernt, ist der Ausfall-
    // Anker der Abgangsknoten = src (Endpunkt) — kein Pfad zu sich selbst →
    // stiller Timeout, KEIN Nack.
    const w = createWorld(11);
    const src = addShip(w, -1500, 0); // id 1
    const a = addStation(w, -500, 0); // id 2
    const b = addStation(w, 500, 0); // id 3
    const dst = addShip(w, 1500, 0); // id 4
    void b;

    sendRouted(w, src, dst, {
      kind: 'command',
      command: {
        type: 'move',
        player: 1,
        entity: dst,
        to: { x: 1400, y: 0 },
        sendTick: w.tick,
        version: 1,
      },
    });
    // nextHop des ersten Hops ist A (lastHop = src).
    expect(w.messageQueue[0]!.nextHop).toBe(a);
    expect(w.messageQueue[0]!.lastHop).toBe(src);

    // A vor Ankunft entfernen → Verlust beim ersten Hop, Anker = src (Endpunkt).
    expect(removeEntity(w, a)).toBe(true);

    expect(
      runUntil(w, (ww) => !ww.messageQueue.some((m) => m.payload.kind === 'command'), 50),
    ).toBe(true);
    expect((w.entities.get(dst) as CombatShip).moveTarget).toBeNull();
    // Kein Nack (Sender kann nicht zu sich selbst routen).
    expect(signalEntries(w, 'nack').length).toBe(0);
  });
});

describe('DIS-76 — MAX_HOPS-Guard', () => {
  it('verwirft eine Nachricht mit hopCount > MAX_HOPS ohne Endlos-Replanung', () => {
    // Direkt eine Hop-Nachricht mit überzogenem hopCount in die Queue legen: der
    // nächste messageQueueSystem-Lauf MUSS sie verwerfen (DROP), nicht neu planen.
    const w = createWorld(12);
    const src = addStation(w, -500, 0); // id 1 (Backbone, existiert → kein Verlust)
    const mid = addStation(w, 0, 0); // id 2 (nextHop, existiert)
    const dst = addStation(w, 500, 0); // id 3

    // Manuell als unterwegs befindlichen Hop einplanen, hopCount bereits am Limit.
    const overLimit: ScheduledMessage = {
      arrivalTick: w.tick,
      seq: 999,
      payload: {
        kind: 'command',
        command: {
          type: 'move',
          player: 1,
          entity: dst,
          to: { x: 400, y: 0 },
          sendTick: w.tick,
          version: 1,
        },
      },
      from: src,
      dest: dst,
      nextHop: mid,
      lastHop: src,
      hopCount: COMMS_CONFIG.MAX_HOPS, // +1 beim Verarbeiten → > MAX_HOPS → DROP
    };
    w.messageQueue.push(overLimit);
    expect(w.messageQueue.length).toBe(1);

    // Ein Tick: messageQueueSystem zieht den fälligen Hop, hopCount→MAX_HOPS+1 → DROP.
    runTick(w);

    // Verworfen: kein neuer Hop-Eintrag, keine Endlos-Replanung.
    expect(w.messageQueue.some((m) => m.payload.kind === 'command')).toBe(false);
    // Keine Zustellung (dst ist Station, kein moveTarget) — und kein Loop:
    // wiederholte Ticks lassen die Queue command-frei.
    runTick(w);
    runTick(w);
    expect(w.messageQueue.some((m) => m.payload.kind === 'command')).toBe(false);
  });
});

// --- F-020: verlorene REPORTS dürfen NICHT als CommandFailure auftauchen ------

/**
 * Sendet eine geroutete Payload `src → A → B → dst` und treibt sie bis auf den Hop
 * A→B (nextHop === B). Entfernt dann B (Verlust vor Ankunft) und läuft, bis der
 * Hop-Eintrag aus der Queue verschwunden ist. Gibt zurück, ob der Verlust eintrat.
 */
function routeAndLoseOnHopAtoB(
  w: WorldState,
  src: EntityId,
  a: EntityId,
  b: EntityId,
  dst: EntityId,
  payload: ScheduledMessage['payload'],
): boolean {
  const matchesPayload = (m: ScheduledMessage): boolean => m.payload.kind === payload.kind;
  sendRouted(w, src, dst, payload);

  const onHopAtoB = (ww: WorldState): boolean =>
    ww.messageQueue.some((m) => matchesPayload(m) && m.lastHop === a && m.nextHop === b);
  if (!runUntil(w, onHopAtoB)) return false;

  if (!removeEntity(w, b)) return false;

  // Lauf bis der ursprüngliche Payload-Eintrag verschwunden ist (Verlust verarbeitet).
  return runUntil(w, (ww) => !ww.messageQueue.some(matchesPayload), 50);
}

describe('F-020 — verlorene Reports erzeugen KEINE CommandFailure', () => {
  it('ein verlorener REPORT produziert weder Nack noch CommandFailure (self-correcting)', () => {
    // Netz: ship(src) — A — B — ship(dst). Ein gerouteter Report geht auf dem Hop
    // A→B verloren (B vor Ankunft zerstört). Reports korrigieren sich über
    // periodische Snapshots — daher: KEIN Nack, KEINE CommandFailure beim Spieler.
    const w = createWorld(20);
    const src = addShip(w, -1500, 0); // id 1
    const a = addStation(w, -500, 0); // id 2
    const b = addStation(w, 500, 0); // id 3
    const dst = addShip(w, 1500, 0); // id 4

    drainCommandFailures(); // Senke vor dem eigentlichen Lauf leeren.

    const lost = routeAndLoseOnHopAtoB(w, src, a, b, dst, {
      kind: 'report',
      report: {
        senderId: src,
        timestamp: w.tick,
        entityId: dst,
        pos: { x: 1500, y: 0 },
        vel: { x: 0, y: 0 },
        heading: 0,
        hp: STATS.combatShip.hp,
        eventType: 'update',
      },
    });
    expect(lost).toBe(true);

    // Kein Nack im Netz (Reports sind nicht quittierbar) …
    expect(signalEntries(w, 'nack').length).toBe(0);
    // … und nach allen Ticks keine CommandFailure beim Spieler.
    expect(drainCommandFailures()).toHaveLength(0);
  });

  it('Kontrolle: ein verlorenes COMMAND erzeugt weiterhin ein Nack (Quittungspflicht)', () => {
    // Dieselbe Verlust-Topologie mit einem move-COMMAND: Commands MÜSSEN quittiert
    // werden — der Verlust erzeugt ein Nack vom Ausfallpunkt (A) zurück zum Sender.
    const w = createWorld(21);
    const src = addShip(w, -1500, 0); // id 1
    const a = addStation(w, -500, 0); // id 2
    const b = addStation(w, 500, 0); // id 3
    const dst = addShip(w, 1500, 0); // id 4

    const lost = routeAndLoseOnHopAtoB(w, src, a, b, dst, {
      kind: 'command',
      command: {
        type: 'move',
        player: 1,
        entity: dst,
        to: { x: 1400, y: 0 },
        sendTick: w.tick,
        version: 1,
      },
    });
    expect(lost).toBe(true);

    // Ein Nack vom Ausfallpunkt (A) zurück zum Sender (src) WURDE erzeugt.
    const sawNack = runUntil(
      w,
      (ww) =>
        signalEntries(ww, 'nack').some(
          (m) =>
            m.payload.kind === 'nack' &&
            m.payload.signal.origFrom === src &&
            m.payload.signal.atNode === a,
        ),
      50,
    );
    expect(sawNack).toBe(true);
  });
});

describe('DIS-76 — Ack bei erfolgreicher Zustellung', () => {
  it('erzeugt eine Ack-Nachricht zurück zum Sender bei terminaler Zustellung', () => {
    // Netz: ship(src) — A — B — ship(dst). Erfolgreiche Multi-Hop-Zustellung an
    // dst muss ein Ack (kind:'ack') vom Ziel zurück an src ins Netz speisen.
    const w = createWorld(13);
    const src = addShip(w, -1500, 0); // id 1
    addStation(w, -500, 0); // id 2 (A)
    addStation(w, 500, 0); // id 3 (B)
    const dst = addShip(w, 1500, 0); // id 4

    sendRouted(w, src, dst, {
      kind: 'command',
      command: {
        type: 'move',
        player: 1,
        entity: dst,
        to: { x: 1400, y: 0 },
        sendTick: w.tick,
        version: 1,
      },
    });

    // Lauf, bis ein Ack-Eintrag in der Queue erscheint (vor seiner finalen Drain).
    const sawAck = runUntil(
      w,
      (ww) =>
        signalEntries(ww, 'ack').some(
          (m) =>
            m.payload.kind === 'ack' &&
            m.payload.signal.origDest === dst &&
            m.payload.signal.origFrom === src &&
            m.dest === src,
        ),
      100,
    );
    expect(sawAck).toBe(true);

    // Das Command selbst wurde ordentlich zugestellt (moveTarget gesetzt).
    expect(runUntil(w, (ww) => (ww.entities.get(dst) as CombatShip).moveTarget !== null, 100)).toBe(
      true,
    );
    expect((w.entities.get(dst) as CombatShip).moveTarget).toEqual({ x: 1400, y: 0 });
  });
});
