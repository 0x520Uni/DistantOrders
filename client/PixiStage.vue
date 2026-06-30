<script setup lang="ts">
// client/PixiStage.vue
// Pixi-Stage-Host + State→Render-Binding (DIS-67). Diese Komponente kennt Pixi/Vue und treibt
// das austauschbare RenderBackend — aber sie mappt NICHTS selbst vom Schema auf VisualEntity:
// sie hält das IntelViewModel (DIS-70), füttert es über die Netz-Naht (colyseusClient.ts) und
// rendert pro Frame dessen `toVisualEntities(tick)` ins PrimitiveBackend (DIS-66).
//
// WICHTIG (CLAUDE.md / ADR-016): `client/` importiert NIE `server/sim`. Kein Sim-/Spielzustand
// wird hier berechnet — nur der projizierte State wird über das View-Model gerendert. Der
// Binding-Layer greift NICHT direkt auf Pixi für Inhalte zu, sondern ausschliesslich über das
// `RenderBackend`-Interface (das Backend besitzt seine eigene Pixi-Hierarchie via `root`).

import { onMounted, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { Application, Container, Point, type FederatedPointerEvent, type Ticker } from 'pixi.js';
import type { Room } from 'colyseus.js';
import { bindRoomToViewModel, matchStore, sendMoveCommand } from './net/colyseusClient';
import { PassThroughIntelView, type IntelViewModel } from './view/intelView';
import { PrimitiveBackend } from './render/PrimitiveBackend';

/**
 * Arena-Radius `R` (Welt-Einheiten) als CLIENTSEITIGE Anzeige-Konstante. Gespiegelt aus der
 * Server-Mapgen-Config (`server/sim/config.ts` MAP.R = 2000) — NICHT importiert, da
 * `client/` nie `server/sim` importiert. Dient nur dem Kamera-Fit (Darstellung), nicht der Sim.
 */
const ARENA_RADIUS = 2000;

/** Optionales Room-Handle (vom Parent gereicht). Solange `null`, bleibt die Stage leer. */
const props = defineProps<{ room: Room | null }>();

/** Container, in den das Pixi-Canvas gehängt wird. */
const stageHost = ref<HTMLDivElement | null>(null);

/** Pixi-Application-Handle (shallowRef: kein tiefes Vue-Reactivity-Tracking auf Pixi-Interna). */
const app = shallowRef<Application | null>(null);

// Render-/View-Schicht (shallowRef: Pixi-/View-Interna nicht reaktiv tracken).
const backend = shallowRef<PrimitiveBackend | null>(null);
const viewModel = shallowRef<IntelViewModel | null>(null);

/** Welt-Container des Backends (für Kamera/Fit: Pan/Zoom auf die Arena). */
let world: Container | null = null;
let tickerCb: ((t: Ticker) => void) | null = null;
/** Verhindert doppeltes Binden, falls das Room-Handle mehrfach/spät eintrifft. */
let boundRoom: Room | null = null;

/**
 * Aktuell ausgewählte EIGENE Schiff-Entity (`combatShip`), oder null. Reine UI-/Auswahl-Information
 * (kein Spielzustand) — der Klick darauf sendet einen `move`-Command, der erst nach Server-
 * Validierung (DIS-64) + Latenz (Phase 2) wirkt. `ref`, damit das Overlay sie anzeigen kann.
 */
const selectedShipId = ref<number | null>(null);

/** Welt-Radius (Pixi) eines Schiffs für Klick-Treffer-Toleranz (großzügig, Anzeige-only). */
const SHIP_PICK_RADIUS = 60;

/** Pointer-Handler-Referenz für sauberes Abmelden. */
let pointerCb: ((e: FederatedPointerEvent) => void) | null = null;

/**
 * Unterdrückt das native Browser-Kontextmenü auf dem Pixi-Canvas (Rechtsklick-Steuerung, DIS-73).
 * Auf dem Canvas-Element registriert, damit Rechtsklick auf der Stage später Steuer-Eingabe wird.
 */
function suppressContextMenu(e: MouseEvent): void {
  e.preventDefault();
}
/** Canvas-Element, auf dem der `contextmenu`-Suppressor hängt (für sauberes Abmelden). */
let contextMenuTarget: HTMLCanvasElement | null = null;

/** Verdrahtet die Netz→View-Naht für ein Room einmalig (idempotent je Room-Instanz). */
function bindRoomIfReady(): void {
  const vm = viewModel.value;
  const room = props.room;
  if (!vm || !room || boundRoom === room) return;
  bindRoomToViewModel(room, vm);
  boundRoom = room;
}

/**
 * Passt den Welt-Container so an, dass die kreisrunde Arena (Radius `R`, Mittelpunkt = Welt-
 * Ursprung) vollständig in den aktuellen Canvas eingepasst und zentriert ist. Reiner Anzeige-
 * Transform — kein Spielzustand. Wird beim Mount und bei jedem Resize aufgerufen.
 */
function fitArena(application: Application, target: Container): void {
  const w = application.renderer.width;
  const h = application.renderer.height;
  // Durchmesser der Arena = 2R; kleinere Canvas-Dimension limitiert den Maßstab (vollständig sichtbar).
  const scale = Math.min(w, h) / (2 * ARENA_RADIUS);
  target.scale.set(scale);
  // Welt-Ursprung (Arena-Mitte) in die Canvas-Mitte legen.
  target.position.set(w / 2, h / 2);
}

/**
 * Wandelt einen globalen (Canvas-)Pointer-Punkt über die inverse Welt-Container-Transform in
 * Welt-Koordinaten — reiner Anzeige-Transform (kein Spielzustand). Nutzt die Pixi-Matrix des
 * `world`-Containers (Kamera-Fit), damit Klick und Render dieselbe Abbildung teilen.
 */
function screenToWorld(application: Application, global: Point): Point | null {
  if (!world) return null;
  return world.toLocal(global, undefined, undefined, true) ?? application.stage.toLocal(global);
}

/**
 * Pointer-Tap auf die Arena. ZWEI Fälle, keine Sim-Berechnung im Client:
 *  1) Tap nahe einer EIGENEN `combatShip` (aus dem Match-Store) → diese auswählen.
 *  2) Tap ins Leere bei bestehender Auswahl → `move`-Command an das ausgewählte eigene Schiff
 *     (`room.send('command', {type:'move',…})`, exakte Vertragsform via sendMoveCommand).
 * Auswahl ist auf EIGENE Einheiten beschränkt; der Server validiert zusätzlich (DIS-64). Drohnen
 * sind NICHT auswählbar/steuerbar (ADR-009) — der Store liefert nur `combatShip`.
 */
function onPointerTap(application: Application, e: FederatedPointerEvent): void {
  const w = screenToWorld(application, e.global.clone());
  if (!w) return;

  // 1) Eigene Schiff-Auswahl: nächstes eigenes combatShip innerhalb der Treffer-Toleranz.
  const units = matchStore.selectableUnits;
  let pickedId: number | null = null;
  let pickedDist = SHIP_PICK_RADIUS;
  for (const u of units) {
    const dx = u.x - w.x;
    const dy = u.y - w.y;
    const d = Math.hypot(dx, dy);
    if (d <= pickedDist) {
      pickedDist = d;
      pickedId = u.id;
    }
  }
  if (pickedId !== null) {
    selectedShipId.value = pickedId;
    return;
  }

  // 2) Move-Command für das bereits ausgewählte eigene Schiff (Klick ins Leere).
  const sel = selectedShipId.value;
  const room = props.room;
  if (sel !== null && room) {
    sendMoveCommand(room, sel, { x: w.x, y: w.y });
  }
}

onMounted(async () => {
  const host = stageHost.value;
  if (!host) return;

  const application = new Application();
  await application.init({
    background: '#0b1020',
    resizeTo: host,
    antialias: true,
  });
  host.appendChild(application.canvas);
  app.value = application;

  // Rechtsklick auf dem Canvas unterdrücken (Pixi-View), damit kein Browser-Kontextmenü erscheint.
  contextMenuTarget = application.canvas;
  contextMenuTarget.addEventListener('contextmenu', suppressContextMenu);

  // View-Model (DIS-70) + Render-Backend (DIS-66). Das Backend liefert seinen Welt-Container `root`.
  const vm = new PassThroughIntelView();
  const be = new PrimitiveBackend();
  viewModel.value = vm;
  backend.value = be;

  // Welt-Container = Kamera-Träger: das Backend-root hängt hinein, der Fit transformiert ihn.
  world = new Container();
  world.addChild(be.root);
  application.stage.addChild(world);
  fitArena(application, world);
  // Bei Canvas-Resize neu einpassen (resizeTo hält die Renderer-Größe aktuell).
  application.renderer.on('resize', () => {
    if (world) fitArena(application, world);
  });

  // Pointer-Eingabe (DIS-68): Schiff-Auswahl + Klick→Move. Die ganze Stage ist interaktiv; der
  // Handler rechnet Screen→World über die Welt-Container-Transform (Anzeige-only, keine Sim).
  application.stage.eventMode = 'static';
  application.stage.hitArea = application.screen;
  pointerCb = (e: FederatedPointerEvent) => onPointerTap(application, e);
  application.stage.on('pointertap', pointerCb);

  // Netz→View-Naht verdrahten, sobald ein Room vorhanden ist (Subscriptions in colyseusClient.ts).
  // Der Join läuft im Parent async und kann NACH diesem Mount eintreffen → zusätzlich per watch.
  bindRoomIfReady();

  // Pro Frame: View-Model → VisualEntity[] → Backend.sync. `tick` aus dem View-Model selbst —
  // P1 = 0-Alter; in Phase 2 trägt das View-Model das echte Alter, ohne dass dieser Aufruf ändert.
  tickerCb = () => {
    const liveBackend = backend.value;
    const liveVm = viewModel.value;
    if (!liveBackend || !liveVm) return;
    // `toVisualEntities(nowTick)`: nowTick ist die View-Model-Uhr (P1 ungenutzt). Wir reichen 0
    // durch — das echte Alter berechnet Phase 2 im View-Model, nicht hier (kein Spielzustand im Client).
    liveBackend.sync(liveVm.toVisualEntities(0));
  };
  application.ticker.add(tickerCb);
});

// Room trifft async (nach dem Mount) ein → dann erst die Netz→View-Naht verdrahten.
watch(
  () => props.room,
  () => bindRoomIfReady(),
);

onBeforeUnmount(() => {
  const application = app.value;
  if (application && tickerCb) application.ticker.remove(tickerCb);
  tickerCb = null;

  if (application && pointerCb) application.stage.off('pointertap', pointerCb);
  pointerCb = null;

  contextMenuTarget?.removeEventListener('contextmenu', suppressContextMenu);
  contextMenuTarget = null;

  // Backend zuerst freigeben (zerstört seinen root + Children), dann die App.
  backend.value?.destroy();
  backend.value = null;
  viewModel.value = null;
  world = null;

  if (application) {
    application.destroy(true, { children: true });
    app.value = null;
  }
});
</script>

<template>
  <div ref="stageHost" class="pixi-stage">
    <div v-if="selectedShipId !== null" class="selection-badge" data-testid="selection">
      Schiff #{{ selectedShipId }} ausgewählt — Klick auf die Karte zum Bewegen
    </div>
  </div>
</template>

<style scoped>
.pixi-stage {
  width: 100%;
  height: 100%;
  position: relative;
}

.selection-badge {
  position: absolute;
  left: 12px;
  bottom: 12px;
  padding: 6px 10px;
  border-radius: 4px;
  background: rgba(11, 16, 32, 0.8);
  color: #cfe0ff;
  font: 12px/1.4 system-ui, sans-serif;
  pointer-events: none;
}
</style>
