<script setup lang="ts">
// client/ui/MapMarkers.vue
// Map-Marker-/Ping-Overlay der Basis-Stufe (I1/DIS-92, KB DIS-A-44). Bei relevanten Ereignissen
// erscheint an der Ereignisposition ein kurzlebiger, kategorie-gefärbter Ping — KEIN Log-Panel,
// KEINE Gewichts-/Attention-Ökonomie (später). Drei Kategorien:
//   - enemy-contact  (neuer Feindkontakt aus dem Intel-Strom D1)
//   - station-danger (eigene Station unter Beschuss / hp sinkt, aus der geteilten Wahrheit)
//   - command-error  (Nack/Verlust aus dem 'ack'-Seitenkanal E2)
//
// Reine HUD-Schicht: leitet alle Marker aus BEREITS vorhandenen Client-Datenquellen ab — derselbe
// geteilte State-Strom + Intel-Seitenkanal, den PixiStage/colyseusClient rendern, plus der
// 'ack'-Kanal, den AckToast konsumiert. KEINE neue Server-Logik.
//
// WICHTIG (CLAUDE.md / ADR-016): `client/` importiert NIE `server/sim`. Pixi ist hier NICHT
// nötig (DOM-Overlay über dem Canvas); die Welt→Screen-Abbildung spiegelt PixiStage.fitArena.

import { onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import type { Room } from 'colyseus.js';
import {
  MarkerEventTracker,
  type IntelView,
  type MatchStateSnapshot,
  type SharedEntitySnapshot,
} from '../view/intelView';
import { matchStore } from '../net/colyseusClient';
import {
  MARKER_COLORS,
  markerFromEvent,
  pruneExpired,
  worldToScreen,
  type MapMarker,
  type MarkerEvent,
} from './mapMarkers';

const props = defineProps<{
  /** Verbundenes Room-Handle (oder null) — Quelle der geteilten Wahrheit + 'intel'/'ack'-Kanäle. */
  room: Room | null;
}>();

/**
 * Arena-Radius (Welt-Einheiten), deckungsgleich zu PixiStage.ARENA_RADIUS (gespiegelt aus
 * server/sim/config.ts MAP.R = 2000, NICHT importiert). Nur fürs Welt→Screen-Mapping.
 */
const ARENA_RADIUS = 2000;

/** Aktive (noch nicht abgelaufene) Marker — die flache Liste, die das Template rendert. */
const markers = ref<MapMarker[]>([]);

/** Container-Element (deckt die Stage) — liefert die Canvas-Größe fürs Welt→Screen-Mapping. */
const overlayRoot = ref<HTMLDivElement | null>(null);

/** Aktuelle Overlay-Größe (px); per ResizeObserver aktuell gehalten. */
const size = ref<{ width: number; height: number }>({ width: 0, height: 0 });

// Diff-/Auflösungs-Zustand (kein Vue-Reactivity-Tracking nötig → shallow/Modul-Variablen).
const tracker = new MarkerEventTracker();
/** Letzte geteilte Wahrheit + letztes Intel — zur Positions-Auflösung von command-error-Zielen. */
const latestShared = shallowRef<MatchStateSnapshot | null>(null);
const latestIntel = shallowRef<IntelView | null>(null);

/** Fortlaufender Render-Key der Marker. */
let nextMarkerId = 1;

/**
 * Zuletzt aus der geteilten Wahrheit gesehener Sim-Tick (Match-Reset-Erkennung, F-023). Sinkt der
 * Tick gegenüber dem zuletzt gesehenen (In-Place-Reset einer neuen Runde), wird die Diff-Basis des
 * Trackers zurückgesetzt, damit Erst-Kontakt-/Erst-Treffer-Pings der neuen Runde nicht still
 * verschluckt werden.
 */
let lastSeenTick = -1;

/** Wandelt eine Marker-Event-Liste in Marker um und hängt sie an die flache Liste. */
function pushEvents(events: MarkerEvent[]): void {
  if (events.length === 0) return;
  const now = Date.now();
  const added = events.map((e) => markerFromEvent(e, nextMarkerId++, now));
  markers.value = [...markers.value, ...added];
}

/** Bildschirm-Position eines Markers (Welt→Screen über die aktuelle Overlay-Größe). */
function screenPos(marker: MapMarker): { x: number; y: number } {
  return worldToScreen(marker.pos, size.value, ARENA_RADIUS);
}

/** Tint (CSS-Farbe) eines Markers nach Kategorie. */
function markerColor(marker: MapMarker): string {
  return MARKER_COLORS[marker.category];
}

// --- Ereignis-Eingänge ------------------------------------------------------------------------

/** (a) Geteilte Wahrheit: Stations-Gefahr (eigene Station hp sinkt) ableiten. */
function onStateChange(state: unknown): void {
  const snapshot = readSharedSnapshot(state);
  // Match-Reset-Erkennung (F-023): fällt der Tick gegenüber dem zuletzt gesehenen, lief eine neue
  // Runde an (In-Place-Reset) → Diff-Basis leeren, sonst werden die ersten Pings der neuen Runde
  // (Erstkontakt/Erst-Treffer) gegen die alte Basis weggefiltert.
  if (snapshot.tick < lastSeenTick) tracker.reset();
  lastSeenTick = snapshot.tick;
  latestShared.value = snapshot;
  pushEvents(tracker.stationDanger(snapshot, matchStore.owner));
}

/** (b) Intel-Seitenkanal: neuer Feindkontakt ableiten. */
function onIntel(view: IntelView): void {
  latestIntel.value = view;
  pushEvents(tracker.enemyContacts(view, matchStore.owner));
}

/** (c) Ack-Seitenkanal: NUR Nack/Verlust → command-error-Marker an der Ziel-/Stationsposition. */
function onAck(message: unknown): void {
  if (typeof message !== 'object' || message === null) return;
  const m = message as { kind?: unknown; target?: unknown; atNode?: unknown };
  if (m.kind !== 'nack') return; // Acks bleiben still (E2-Vertrag)
  const targetId = typeof m.target === 'number' ? m.target : undefined;
  const atNode = typeof m.atNode === 'number' ? m.atNode : undefined;
  const pos = resolveCommandErrorPos(targetId, atNode);
  if (pos === null) return; // keine Position auflösbar → kein Ping (Basis-Stufe)
  pushEvents([{ category: 'command-error', pos, entityId: targetId }]);
}

/**
 * Position eines Befehls-Fehlers (Nack). Bevorzugt das betroffene Ziel-Entity (`target`), sonst
 * den Ausfall-Knoten (`atNode`), aufgelöst über die zuletzt empfangenen Ströme (geteilte Wahrheit
 * + Intel = eigene Schiffe/Stationen). Fällt auf die eigene Station zurück (Befehls-Ursprung).
 */
function resolveCommandErrorPos(
  targetId: number | undefined,
  atNode: number | undefined,
): { x: number; y: number } | null {
  return (
    positionOf(targetId) ??
    positionOf(atNode) ??
    positionOf(matchStore.ownStationId ?? undefined)
  );
}

/** Welt-Position einer Entity-Id über geteilte Wahrheit, dann Intel. `null` wenn unbekannt. */
function positionOf(id: number | undefined): { x: number; y: number } | null {
  if (id === undefined) return null;
  const shared = latestShared.value;
  if (shared !== null) {
    for (const e of shared.entities) {
      if (e.id === id) return { x: e.x, y: e.y };
    }
  }
  const intel = latestIntel.value;
  if (intel !== null) {
    for (const e of intel.entities) {
      if (e.id === id) return { x: e.pos.x, y: e.pos.y };
    }
  }
  return null;
}

/** Baut aus dem Colyseus-State (MapSchema) einen flachen, schema-runtime-freien Snapshot. */
function readSharedSnapshot(state: unknown): MatchStateSnapshot {
  const s = state as {
    tick?: number;
    winner?: number;
    entities?: { forEach(cb: (e: SharedEntitySnapshot) => void): void };
  };
  const entities: SharedEntitySnapshot[] = [];
  s.entities?.forEach((e) => {
    entities.push({
      id: e.id,
      kind: e.kind,
      x: e.x,
      y: e.y,
      owner: e.owner,
      team: e.team,
      hp: e.hp,
      ironStore: e.ironStore,
      ore: e.ore,
    });
  });
  return { tick: s.tick ?? 0, winner: s.winner ?? -1, entities };
}

// --- Room-Bindung + Lebenszyklus --------------------------------------------------------------

let detachState: (() => void) | null = null;
let detachIntel: (() => void) | null = null;
let detachAck: (() => void) | null = null;

/** (Re)Abonniert die drei Eingangs-Kanäle am aktuellen Room-Handle (idempotent je Room). */
function bind(room: Room | null): void {
  unbind();
  // Frischer Room → Diff-Basis + Tick-Anker zurücksetzen (kein Übersprechen zwischen Rooms).
  tracker.reset();
  lastSeenTick = -1;
  if (room === null) return;
  // `room.onStateChange` ist ein aufrufbares Signal, das zusätzlich `.remove(cb)` trägt (colyseus.js
  // core/signal) — der echte Detacher (F-017/F-006). Beim Room-Wechsel/Unbind den Handler wieder
  // abmelden, sonst leakt er über die Room-Lebensdauer hinaus.
  room.onStateChange(onStateChange);
  detachState = () => room.onStateChange.remove(onStateChange);
  const offIntel = room.onMessage('intel', onIntel);
  detachIntel = typeof offIntel === 'function' ? offIntel : null;
  const offAck = room.onMessage('ack', onAck);
  detachAck = typeof offAck === 'function' ? offAck : null;
}

function unbind(): void {
  detachState?.();
  detachIntel?.();
  detachAck?.();
  detachState = null;
  detachIntel = null;
  detachAck = null;
}

let resizeObserver: ResizeObserver | null = null;
let rafId: number | null = null;

/** Pro Frame: abgelaufene Marker entfernen (flache Liste, Auto-Expire — Basis-Stufe). */
function tick(): void {
  const now = Date.now();
  const pruned = pruneExpired(markers.value, now);
  if (pruned.length !== markers.value.length) markers.value = pruned;
  rafId = requestAnimationFrame(tick);
}

function measure(): void {
  const el = overlayRoot.value;
  if (el) size.value = { width: el.clientWidth, height: el.clientHeight };
}

watch(() => props.room, (room) => bind(room), { immediate: true });

onMounted(() => {
  measure();
  if (typeof ResizeObserver !== 'undefined' && overlayRoot.value) {
    resizeObserver = new ResizeObserver(() => measure());
    resizeObserver.observe(overlayRoot.value);
  }
  rafId = requestAnimationFrame(tick);
});

onBeforeUnmount(() => {
  unbind();
  resizeObserver?.disconnect();
  resizeObserver = null;
  if (rafId !== null) cancelAnimationFrame(rafId);
  rafId = null;
});
</script>

<template>
  <!-- DOM-Overlay über dem Pixi-Canvas; klick-durchlässig (pointer-events: none). -->
  <div ref="overlayRoot" class="map-markers" data-testid="map-markers">
    <div
      v-for="marker in markers"
      :key="marker.id"
      class="map-marker"
      :class="`map-marker--${marker.category}`"
      :data-testid="`marker-${marker.category}`"
      :style="{
        left: `${screenPos(marker).x}px`,
        top: `${screenPos(marker).y}px`,
        '--marker-color': markerColor(marker),
      }"
    >
      <span class="map-marker-ring" />
    </div>
  </div>
</template>

<style scoped>
.map-markers {
  position: absolute;
  inset: 0;
  pointer-events: none;
  overflow: hidden;
  z-index: 25;
}

.map-marker {
  position: absolute;
  transform: translate(-50%, -50%);
  width: 0;
  height: 0;
}

.map-marker-ring {
  display: block;
  position: absolute;
  left: 0;
  top: 0;
  width: 18px;
  height: 18px;
  margin: -9px 0 0 -9px;
  border-radius: 50%;
  border: 2px solid var(--marker-color, #fff);
  box-shadow: 0 0 6px var(--marker-color, #fff);
  animation: map-marker-ping 0.9s ease-out infinite;
}

@keyframes map-marker-ping {
  0% {
    transform: scale(0.5);
    opacity: 0.9;
  }
  100% {
    transform: scale(1.8);
    opacity: 0;
  }
}
</style>
