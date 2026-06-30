// server/sim/comms/routing.ts
// On-demand Comms-Routing (DIS-75 / KB DIS-A-36 §Routing): Dijkstra über den
// vollständigen gewichteten Graphen (A1 `edgeCost`) + Hop-Scheduling.
//
// Routing-Entscheidungen fallen NUR an zwei Zeitpunkten (DIS-A-36 §Routing):
//   1. Send-Event:    Dijkstra rechnen, NUR den ersten Hop terminieren.
//   2. Hop-Ankunft:   vom erreichten Backbone-Knoten aus den nächsten Hop neu
//                     berechnen und neu einplanen.
// Dazwischen ist die Nachricht ein reiner Queue-Eintrag (kein Per-Tick-Routing).
//
// Determinismus (DIS-A-36 §Determinismus / .claude/rules/typescript-sim.md):
//   - Integer-Tick-Kosten (edgeCost = ceil), keine Floats in der Ankunftszeit,
//   - Dijkstra mit stabilem Tie-Break nach Knoten-ID (kleinste gewinnt),
//   - kein PRNG, kein Math.random/Date.now.
//
// Topologie-Regel (DIS-A-36 §Zwei Knotenklassen): nur Backbone-Knoten dürfen
// ZWISCHEN-Hop sein; Endpunkte (Schiffe/Scouts) sind nur Quelle/Senke. Routing
// rechnet über die REALEN aktuellen Positionen (DIS-A-36 §Reale Positionen) —
// Spawn/Destroy zwischen zwei Hops wirken automatisch, da `deriveNodes`/
// `nodeExists` pro Routing-Event frisch aus `w.entities` ableiten (kein Cache).
//
// Knotenverlust, MAX_HOPS-Guard und Ack/Nack-Rahmen sind DIS-76 (A3) und ERGÄNZEN
// den DIS-75-Erfolgspfad (A2) — sie duplizieren ihn NICHT (DIS-A-36 §Lebenszyklus):
//   - nextHop-Knoten vor Ankunft zerstört → VERLUST (Nachricht NICHT zustellen);
//     bei NACK_ON_LOSS ein Nack vom Ausfallpunkt, falls ein Pfad zum Sender besteht,
//     sonst stiller Timeout.
//   - hopCount > MAX_HOPS → DROP (kein Re-Routing, Zyklus-/Pathologieschutz).
//   - erfolgreiche (terminale) Zustellung → Ack zurück über dasselbe Netz.

import type { EntityId, WorldState } from '../types.js';
import type { CommsSignal, ScheduledMessage } from '../commands.js';
import { isRoutedInTransit, schedule } from '../commands.js';
import { COMMS_CONFIG } from '../config.js';
import { type CommsNode, deriveNodes, edgeCost, nodeClass, nodeExists } from './network.js';

/** Ergebnis einer Routing-Entscheidung: nächster Hop + Kantenkosten in Ticks. */
export interface NextHop {
  /** Nächster anzulaufender Knoten auf dem kürzesten Pfad zum Ziel. */
  nextHop: EntityId;
  /** Tick-Kosten der Kante zum nächsten Hop (Integer, edgeCost). */
  cost: number;
  /** True, wenn `nextHop === to` — dieser Hop stellt zu (kein weiterer Re-Route). */
  delivers: boolean;
}

/**
 * Berechnet per Dijkstra den kostenminimalen Pfad von `from` nach `to` über den
 * vollständigen gewichteten Graphen (jedes Knotenpaar hat eine Kante, A1
 * `edgeCost`). Gibt die Knotenfolge inkl. Endpunkte zurück (`[from, …, to]`) oder
 * `null`, wenn `from`/`to` keine Knoten sind.
 *
 * Topologie-Beschränkung: nur Backbone-Knoten dürfen ZWISCHEN-Hop sein. Endpunkte
 * werden nur als Start (`from`) bzw. Ziel (`to`) zugelassen, nie als Durchgang —
 * ein Endpunkt darf keinen fremden Verkehr tragen (DIS-A-36).
 *
 * Determinismus: stabiler Tie-Break nach Knoten-ID (bei gleicher Distanz gewinnt
 * die kleinere `EntityId`). Kein PRNG. Integer-Kantenkosten.
 */
export function dijkstra(w: WorldState, from: EntityId, to: EntityId): EntityId[] | null {
  const nodes = deriveNodes(w);
  const byId = new Map<EntityId, CommsNode>();
  for (const n of nodes) byId.set(n.id, n);

  const src = byId.get(from);
  const dst = byId.get(to);
  if (!src || !dst) return null;
  if (from === to) return [from];

  // Erlaubte Zwischen-Knoten: Backbone (+ immer Quelle und Senke selbst, auch
  // wenn sie Endpunkte sind). Endpunkte ≠ from/to dürfen NICHT durchleiten.
  const passable = (n: CommsNode): boolean =>
    n.class === 'backbone' || n.id === from || n.id === to;

  const dist = new Map<EntityId, number>();
  const prev = new Map<EntityId, EntityId>();
  const visited = new Set<EntityId>();
  for (const n of nodes) dist.set(n.id, Number.POSITIVE_INFINITY);
  dist.set(from, 0);

  // Lineare Min-Auswahl (≤ ~64 Knoten → Dijkstra trivial, DIS-A-36). Stabiler
  // Tie-Break: bei gleicher Distanz die kleinere EntityId. Iteration über die
  // (in Insertion-Order stabile) Knotenliste.
  while (true) {
    let u: CommsNode | null = null;
    let best = Number.POSITIVE_INFINITY;
    for (const n of nodes) {
      if (visited.has(n.id)) continue;
      if (!passable(n)) continue;
      const d = dist.get(n.id)!;
      if (d < best || (d === best && u !== null && n.id < u.id)) {
        best = d;
        u = n;
      }
    }
    if (u === null || best === Number.POSITIVE_INFINITY) break;
    if (u.id === to) break;
    visited.add(u.id);

    // Vollständiger Graph: u hat eine Kante zu jedem anderen passierbaren Knoten.
    for (const v of nodes) {
      if (visited.has(v.id)) continue;
      if (v.id === u.id) continue;
      if (!passable(v)) continue;
      const alt = best + edgeCost(u, v);
      const cur = dist.get(v.id)!;
      // Echte Verbesserung ODER gleiche Distanz mit kleinerem Vorgänger-Tie-Break:
      // wir wollen einen deterministischen, reproduzierbaren Pfad. Bei Gleichstand
      // bevorzugen wir den Vorgänger mit kleinerer ID (stabil).
      if (alt < cur) {
        dist.set(v.id, alt);
        prev.set(v.id, u.id);
      } else if (alt === cur) {
        const existing = prev.get(v.id);
        if (existing === undefined || u.id < existing) {
          prev.set(v.id, u.id);
        }
      }
    }
  }

  if (!Number.isFinite(dist.get(to)!)) return null;

  // Pfad rückwärts rekonstruieren.
  const path: EntityId[] = [];
  let cur: EntityId | undefined = to;
  while (cur !== undefined) {
    path.push(cur);
    if (cur === from) break;
    cur = prev.get(cur);
  }
  if (path[path.length - 1] !== from) return null;
  path.reverse();
  return path;
}

/**
 * Bestimmt den nächsten Hop für eine Nachricht, die sich aktuell am Knoten `at`
 * befindet und nach `dest` will (Send-Event: `at === from`; Hop-Ankunft:
 * `at === erreichter nextHop`). Rechnet on-demand Dijkstra über die realen
 * Positionen und liefert den ersten Folgeknoten + dessen edgeCost in Ticks.
 *
 * Gibt `null`, wenn kein Pfad existiert (z.B. `at`/`dest` sind keine Knoten mehr —
 * Knotenverlust-Behandlung ist A3).
 */
export function routeNextHop(w: WorldState, at: EntityId, dest: EntityId): NextHop | null {
  const path = dijkstra(w, at, dest);
  if (path === null || path.length < 2) {
    // Bereits am Ziel (path === [dest]) ergibt keine Hop-Entscheidung.
    return null;
  }
  const next = path[1]!;
  // First-hop edgeCost direkt aus den beiden Endpunkt-Entities ableiten, statt die
  // volle Knotenmenge erneut über `deriveNodes` herzuleiten (F-029, perf). `dijkstra`
  // hat bereits bestätigt, dass `at` und `next` echte Knoten auf dem Pfad sind, also
  // existieren beide Entities und `nodeClass` liefert hier garantiert eine Klasse.
  const eAt = w.entities.get(at)!;
  const eNext = w.entities.get(next)!;
  const a: CommsNode = { id: at, class: nodeClass(eAt)!, pos: eAt.pos };
  const b: CommsNode = { id: next, class: nodeClass(eNext)!, pos: eNext.pos };
  const cost = edgeCost(a, b);
  return { nextHop: next, cost, delivers: next === dest };
}

/**
 * Send-Event (DIS-A-36 §Routing 1): plant eine latenzbehaftet zu routende
 * Nachricht ein. Berechnet per Dijkstra den ersten Hop ab `from` und terminiert
 * NUR diesen einen Hop (`arrivalTick = w.tick + cost`); die Routing-Felder
 * (`from/dest/nextHop/hopCount`) werden auf die Nachricht geschrieben. Onward-
 * Routing übernimmt danach `messageQueueSystem` (Pipeline-Schritt 6).
 *
 * Gibt `true` zurück, wenn ein erster Hop eingeplant wurde; `false`, wenn kein
 * Pfad existiert (Quelle/Ziel sind keine Knoten). `payload` ist die generische
 * Message-Payload (`{ kind:'command'; command }` u.ä.).
 */
export function sendRouted(
  w: WorldState,
  from: EntityId,
  dest: EntityId,
  payload: ScheduledMessage['payload'],
): boolean {
  const hop = routeNextHop(w, from, dest);
  if (hop === null) return false;
  scheduleRouted(w, payload, w.tick + hop.cost, {
    from,
    dest,
    nextHop: hop.nextHop,
    lastHop: from, // Abgangsknoten des ersten Hops ist die Quelle selbst.
    hopCount: 1,
  });
  return true;
}

/** Routing-Metadaten, die eine eingeplante Nachricht beim Hop trägt. */
interface RoutingMeta {
  from: EntityId;
  dest: EntityId;
  nextHop: EntityId;
  /** Abgangsknoten dieses Hops (für Nack-Ursprung bei Verlust des nextHop). */
  lastHop: EntityId;
  hopCount: number;
}

/**
 * Plant eine geroutete Nachricht über das bestehende `schedule`-Primitiv ein und
 * heftet die Routing-Felder additiv an den erzeugten Queue-Eintrag. Wiederverwendet
 * das sortierte Insert + den deterministischen `seq`-Tie-Break aus commands.ts —
 * KEIN paralleler Queue-Pfad.
 */
function scheduleRouted(
  w: WorldState,
  payload: ScheduledMessage['payload'],
  arrivalTick: number,
  meta: RoutingMeta,
): ScheduledMessage {
  const msg = schedule(w, payload, arrivalTick);
  msg.from = meta.from;
  msg.dest = meta.dest;
  msg.nextHop = meta.nextHop;
  msg.lastHop = meta.lastHop;
  msg.hopCount = meta.hopCount;
  return msg;
}

export { scheduleRouted };

/**
 * Pipeline-Schritt 6 (DIS-A-36 §Routing 2): Onward-Routing der gehopten
 * Nachrichten. Für jede latenzbehaftet geroutete, noch UNTERWEGS befindliche
 * Nachricht, deren `nextHop`-Ankunft fällig ist (`arrivalTick <= w.tick`):
 *
 *  - sie ist nun am Knoten `nextHop` angekommen,
 *  - berechne von dort on-demand den nächsten Hop zum `dest`,
 *  - entferne den alten Eintrag und plane einen neuen mit aktualisiertem
 *    `nextHop`, `hopCount+1` und `arrivalTick = w.tick + cost` ein.
 *
 * Erreicht der nächste Hop direkt das Endziel (`nextHop === dest`), wird der neue
 * Eintrag als TERMINAL geplant (nicht mehr „in transit") — der reguläre
 * Command-Intake (Schritt 1) stellt ihn bei seiner Ankunft über `drainDue` /
 * `deliverPayload` zu (KEIN paralleler Zustellpfad).
 *
 * Verlust/Guard/Ack-Nack (DIS-76, DIS-A-36 §Lebenszyklus) ERGÄNZT diesen Pfad:
 *  - VERLUST: ist der `nextHop`-Knoten bei Ankunft NICHT mehr vorhanden (zwischen
 *    Hops zerstört, `nodeExists` über die realen Positionen), wird die Nachricht
 *    NICHT zugestellt; bei `NACK_ON_LOSS` ein Nack vom Ausfallpunkt (= dem zuletzt
 *    durchlaufenen Knoten) zurück zum Sender, falls von dort ein Pfad besteht —
 *    sonst stiller Timeout.
 *  - DROP: `hopCount > MAX_HOPS` verwirft die Nachricht ohne Re-Routing (reiner
 *    Zyklus-/Pathologieschutz, KEIN Nack).
 *  - ACK: erreicht der nächste Hop das Endziel (terminale Zustellung), wird ein
 *    Ack vom Ziel zurück über dasselbe Netz erzeugt (nur für Nutz-Payloads, nicht
 *    für ack/nack selbst → kein Ack-of-Ack-Loop).
 *
 * Headless/deterministisch: iteriert die sortierte Queue in stabiler Reihenfolge,
 * kein PRNG, Integer-Tick-Ankunft.
 */
export function messageQueueSystem(w: WorldState): void {
  const q = w.messageQueue;
  // Fällige, unterwegs befindliche Einträge einsammeln (vor dem Mutieren der
  // Queue, damit das Re-Scheduling nicht über frisch eingefügte Einträge stolpert).
  const arrived: ScheduledMessage[] = [];
  for (const m of q) {
    if (m.arrivalTick > w.tick) break; // Queue ist nach arrivalTick sortiert.
    if (isRoutedInTransit(m)) arrived.push(m);
  }
  if (arrived.length === 0) return;

  for (const m of arrived) {
    // Alten Eintrag aus der Queue entfernen.
    const idx = q.indexOf(m);
    if (idx >= 0) q.splice(idx, 1);

    const at = m.nextHop!; // Knoten, an dem die Nachricht jetzt ankommen soll.
    const from = m.from!;
    const dest = m.dest!;
    // Abgangsknoten dieses Hops: der noch existente Anker für ein Verlust-Nack.
    const lastHop = m.lastHop ?? from;
    const hopCount = (m.hopCount ?? 0) + 1;

    // VERLUST (DIS-A-36 §Lebenszyklus): der nextHop-Knoten wurde vor Ankunft
    // zerstört. Nachricht NICHT zustellen; bei NACK_ON_LOSS ein Nack vom
    // Ausfallpunkt (lastHop) zurück zum Sender erzeugen.
    if (!nodeExists(w, at)) {
      emitNackOnLoss(w, m, from, lastHop);
      continue;
    }

    // DROP (Sicherheitsdeckel, Zyklus-/Pathologieschutz, DIS-A-36): kein
    // Re-Routing, KEIN Nack — pathologische Loops bleiben damit begrenzt.
    if (hopCount > COMMS_CONFIG.MAX_HOPS) continue;

    const hop = routeNextHop(w, at, dest);
    if (hop === null) {
      // Kein Pfad ab dem (noch existierenden) Knoten — z.B. Ziel verschwunden.
      // Wie ein Verlust behandeln: Nack vom Ausfallpunkt (hier `at`, da noch
      // existent), sonst stiller Timeout.
      emitNackOnLoss(w, m, from, at);
      continue;
    }

    // ACK (DIS-A-36 §Ack/Nack): terminale Zustellung steht bevor (nextHop === dest,
    // wird durch Schritt 1 zugestellt). Ack vom Ziel zurück über dasselbe Netz —
    // nur für Nutz-Payloads, nicht für ack/nack selbst (kein Endlos-Quittungsloop).
    // `hop.delivers` (nextHop === dest, von routeNextHop über die realen Knoten
    // berechnet) garantiert bereits, dass `dest` ein existierender Knoten ist —
    // ein separater `nodeExists(w, dest)`-Guard wäre redundant (F-028).
    if (hop.delivers && isAckable(m.payload)) {
      sendSignal(w, 'ack', { origFrom: from, origDest: dest, atNode: dest });
    }

    scheduleRouted(w, m.payload, w.tick + hop.cost, {
      from,
      dest,
      nextHop: hop.nextHop,
      lastHop: at, // dieser Hop ging von `at` aus.
      hopCount,
    });
  }
}

/**
 * Ob eine Payload ein Ack/Nack auslösen soll. NUR Commands sind quittierbar
 * (Ack bei terminaler Zustellung, Nack bei Verlust) — der Spieler erwartet für
 * jeden Befehl eine Quittung (DIS-A-12 §Ack/Nack).
 *
 * Reports sind BEWUSST NICHT quittierbar (F-020): ein verlorener Report darf NICHT
 * über den Nack-Kanal als `CommandFailure` beim Spieler landen — Report-Verluste
 * korrigieren sich selbst über die periodischen Snapshot-Reports (DIS-A-41), ein
 * Nack würde einen self-correcting Verlust mit einer echten Befehls-Ablehnung
 * verwechseln. Ack/Nack-Signale selbst werden ohnehin nie quittiert (kein
 * Ack-of-Ack-/Nack-of-Nack-Loop) — durch `kind === 'command'` mit abgedeckt.
 */
function isAckable(payload: ScheduledMessage['payload']): boolean {
  return payload.kind === 'command';
}

/**
 * Erzeugt bei Verlust ein Nack vom Ausfallpunkt (DIS-A-36 §Ack/Nack): vom
 * Ausfall-nächsten, noch existierenden Knoten (`anchor` = Abgangsknoten des
 * verlorenen Hops bzw. der Knoten, an dem kein Weiterpfad mehr besteht) zurück zum
 * ursprünglichen Sender (`from`), falls von dort ein Pfad besteht — sonst stiller
 * Timeout (`sendRouted` liefert dann `false`).
 *
 * Nack nur, wenn `NACK_ON_LOSS` aktiv ist UND die verlorene Nachricht eine
 * Nutz-Payload war (kein Nack-of-Nack). `anchor` und `from` müssen als Knoten noch
 * existieren, sonst stiller Timeout.
 */
function emitNackOnLoss(
  w: WorldState,
  m: ScheduledMessage,
  from: EntityId,
  anchor: EntityId,
): void {
  if (!COMMS_CONFIG.NACK_ON_LOSS) return;
  if (!isAckable(m.payload)) return;
  if (!nodeExists(w, anchor) || !nodeExists(w, from)) return;
  sendSignal(w, 'nack', { origFrom: from, origDest: m.dest!, atNode: anchor });
}

/**
 * Speist ein Ack/Nack-Signal als gerouteten Verkehr ZURÜCK zum ursprünglichen
 * Sender (`signal.origFrom`) ein, ausgehend vom Erzeugungsknoten (`signal.atNode`).
 * Wiederverwendet exakt den Send-Erfolgspfad (`sendRouted` → Dijkstra/Hop-Queue),
 * KEIN paralleler Routing-Pfad. Besteht kein Pfad zurück, verfällt das Signal
 * still (`sendRouted` liefert `false`).
 */
function sendSignal(
  w: WorldState,
  kind: 'ack' | 'nack',
  signal: CommsSignal,
): void {
  const payload: ScheduledMessage['payload'] =
    kind === 'ack' ? { kind: 'ack', signal } : { kind: 'nack', signal };
  sendRouted(w, signal.atNode, signal.origFrom, payload);
}
