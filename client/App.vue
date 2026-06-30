<script setup lang="ts">
// client/App.vue
// Root-Komponente. Hostet die Pixi-Stage, stößt den Colyseus-Auto-Join an und zeigt ein
// Minimal-HUD (DIS-68): Lager-Eisen der eigenen Station + Build-Buttons (Drohne/Schiff).
//
// Trennung (Ticket-Constraint): die eigentliche Colyseus-Logik lebt in net/colyseusClient.ts,
// das Pixi-Rendering in PixiStage.vue. App.vue verdrahtet beides nur und liest fürs HUD die
// abgeleiteten Werte aus dem Match-Store (keine Sim-Berechnung, kein Schema-Runtime). Das
// State→Render-Binding (DIS-67) lebt in PixiStage: App.vue reicht das Room-Handle als Prop.

import { onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import type { Room } from 'colyseus.js';
import PixiStage from './PixiStage.vue';
import DevOverlay from './ui/DevOverlay.vue';
import AckToast from './ui/AckToast.vue';
import MapMarkers from './ui/MapMarkers.vue';
import { joinMatch, matchStore, sendBuildCommand } from './net/colyseusClient';

/** Verbundenes Room-Handle (oder null, solange/falls kein Join). */
const room = shallowRef<Room | null>(null);

/** App-Root-Element — Ziel des globalen `contextmenu`-Suppressors (Rechtsklick-Steuerung, DIS-73). */
const appRoot = ref<HTMLDivElement | null>(null);

/** Unterdrückt das native Browser-Kontextmenü, damit Rechtsklick später Steuer-Eingabe wird. */
function suppressContextMenu(e: MouseEvent): void {
  e.preventDefault();
}

// HUD-Spiegelwerte aus dem Match-Store (read-only Sicht; Store ist die Quelle der Wahrheit).
const iron = ref(0);
const owner = ref<number | null>(null);

/** Aktualisiert die reaktiven HUD-Werte aus dem Match-Store (bei jedem State-Change). */
function refreshHud(): void {
  iron.value = matchStore.ownIron;
  owner.value = matchStore.owner;
}

let unsubscribe: (() => void) | null = null;

onMounted(async () => {
  // Globaler Rechtsklick-Suppressor auf dem App-Root (zusätzlich zum Canvas in PixiStage).
  appRoot.value?.addEventListener('contextmenu', suppressContextMenu);
  // Store-Abo VOR dem Join: jeder State-Change aktualisiert das HUD.
  unsubscribe = matchStore.subscribe(refreshHud);
  refreshHud();
  try {
    room.value = await joinMatch();
  } catch {
    // joinMatch() loggt den Fehler bereits; UI-Fehlerbehandlung folgt später.
  }
});

onBeforeUnmount(() => {
  appRoot.value?.removeEventListener('contextmenu', suppressContextMenu);
  unsubscribe?.();
  unsubscribe = null;
});

/** Sendet einen `build`-Command an die eigene Station (exakte Vertragsform via Netz-Schicht). */
function build(unit: 'miningDrone' | 'combatShip'): void {
  if (room.value) sendBuildCommand(room.value, unit);
}
</script>

<template>
  <div ref="appRoot" class="app-root">
    <PixiStage :room="room" />

    <!-- Map-Marker/Pings (I1/DIS-92, Basis-Stufe): kurzlebige, kategorie-gefärbte Pings an der
         Ereignisposition — Feindkontakt + Stationsgefahr (Intel/geteilte Wahrheit) und
         Command-Fehler (Nack/Verlust vom 'ack'-Kanal E2). Kein Log-Panel. Liest dieselben
         Datenquellen am Room-Handle wie Stage/AckToast (reine HUD-Schicht). -->
    <MapMarkers :room="room" />

    <!-- Dev-Overlay (DIS-73): Taste P toggelt; Perspektivwahl Spieler 1 / Spieler 2 / Observer. -->
    <DevOverlay />

    <!-- Ack/Nack-Hinweis (DIS-85): dezente Warnung NUR bei Befehls-Verlust/-Ablehnung (Nack);
         erfolgreiche Acks bleiben still. Liest den 'ack'-Seitenkanal am Room-Handle. -->
    <AckToast :room="room" />

    <!-- Minimal-HUD (DIS-68): Lager-Eisen + Build-Buttons. Eigentliche Sends in der Netz-Schicht. -->
    <div class="hud" data-testid="hud">
      <div class="hud-iron" data-testid="iron">Eisen: {{ Math.floor(iron) }}</div>
      <div class="hud-buttons">
        <button data-testid="build-drone" :disabled="owner === null" @click="build('miningDrone')">
          Mining-Drohne bauen
        </button>
        <button data-testid="build-ship" :disabled="owner === null" @click="build('combatShip')">
          Kampfschiff bauen
        </button>
      </div>
    </div>
  </div>
</template>

<style>
html,
body,
#app {
  margin: 0;
  height: 100%;
}

.app-root {
  width: 100vw;
  height: 100vh;
  overflow: hidden;
  position: relative;
}

.hud {
  position: absolute;
  top: 12px;
  left: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 6px;
  background: rgba(11, 16, 32, 0.82);
  color: #e6eeff;
  font: 13px/1.4 system-ui, sans-serif;
  z-index: 10;
}

.hud-iron {
  font-weight: 600;
}

.hud-buttons {
  display: flex;
  gap: 8px;
}

.hud-buttons button {
  cursor: pointer;
  padding: 5px 9px;
  border: 1px solid #2a3550;
  border-radius: 4px;
  background: #16203a;
  color: #cfe0ff;
  font: 12px system-ui, sans-serif;
}

.hud-buttons button:disabled {
  opacity: 0.5;
  cursor: default;
}
</style>
