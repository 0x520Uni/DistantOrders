<script setup lang="ts">
// client/ui/DevOverlay.vue
// Dev-Overlay (DIS-73): Toggle per Taste `P`, Auswahl der Render-Perspektive
// (Spieler 1 / Spieler 2 / Observer). REINES Client-UI — keine Sim-/Spiel-Logik. Die Wahl wird in
// den prozessweiten `perspectiveStore` (view/perspective.ts) geschrieben, den die spätere Netz-/
// View-Schicht (D1/J1) als "welcher Intel-Strom wird gerendert" konsumiert. Dieses Overlay koppelt
// NICHT hart an jene Tickets — es stellt nur den Umschalt-Zustand bereit.
//
// WICHTIG (CLAUDE.md / ADR-016): `client/` importiert NIE `server/sim`.

import { onBeforeUnmount, onMounted, ref } from 'vue';
import { perspectiveStore, type Perspective } from '../view/perspective';

/** Sichtbarkeit des Overlays — startet versteckt, Taste `P` toggelt. */
const visible = ref(false);

/** Reaktive Spiegelung der aktuellen Perspektive (für die Button-Hervorhebung). */
const perspective = ref<Perspective>(perspectiveStore.get());

let unsubscribe: (() => void) | null = null;

/** Tastatur-Handler: nur `P` (case-insensitiv) toggelt das Overlay; sonst kein Eingriff. */
function onKeyDown(e: KeyboardEvent): void {
  if (e.key === 'p' || e.key === 'P') {
    visible.value = !visible.value;
  }
}

onMounted(() => {
  window.addEventListener('keydown', onKeyDown);
  unsubscribe = perspectiveStore.subscribe((p) => {
    perspective.value = p;
  });
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeyDown);
  unsubscribe?.();
  unsubscribe = null;
});

/** Setzt einen konkreten Spieler-Intel-Strom als aktive Perspektive. */
function selectPlayer(playerId: number): void {
  perspectiveStore.setPlayer(playerId);
}

/** Setzt die ungefilterte Beobachter-Sicht als aktive Perspektive. */
function selectObserver(): void {
  perspectiveStore.setObserver();
}

/** Ob die gegebene Spieler-Perspektive aktuell aktiv ist (für die Hervorhebung). */
function isPlayer(playerId: number): boolean {
  return perspective.value.mode === 'player' && perspective.value.playerId === playerId;
}

/** Ob aktuell die Observer-Perspektive aktiv ist. */
function isObserver(): boolean {
  return perspective.value.mode === 'observer';
}
</script>

<template>
  <div v-if="visible" class="dev-overlay" data-testid="dev-overlay">
    <div class="dev-overlay-title">Dev-Perspektive</div>
    <div class="dev-overlay-options">
      <button
        type="button"
        data-testid="perspective-player-1"
        :class="{ active: isPlayer(0) }"
        @click="selectPlayer(0)"
      >
        Spieler 1
      </button>
      <button
        type="button"
        data-testid="perspective-player-2"
        :class="{ active: isPlayer(1) }"
        @click="selectPlayer(1)"
      >
        Spieler 2
      </button>
      <button
        type="button"
        data-testid="perspective-observer"
        :class="{ active: isObserver() }"
        @click="selectObserver()"
      >
        Observer
      </button>
    </div>
    <div class="dev-overlay-hint">Taste P: ein-/ausblenden</div>
  </div>
</template>

<style scoped>
.dev-overlay {
  position: absolute;
  top: 12px;
  right: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 6px;
  background: rgba(11, 16, 32, 0.88);
  color: #e6eeff;
  font: 13px/1.4 system-ui, sans-serif;
  z-index: 20;
}

.dev-overlay-title {
  font-weight: 600;
}

.dev-overlay-options {
  display: flex;
  gap: 8px;
}

.dev-overlay-options button {
  cursor: pointer;
  padding: 5px 9px;
  border: 1px solid #2a3550;
  border-radius: 4px;
  background: #16203a;
  color: #cfe0ff;
  font: 12px system-ui, sans-serif;
}

.dev-overlay-options button.active {
  border-color: #4f7bd6;
  background: #233458;
  color: #ffffff;
}

.dev-overlay-hint {
  opacity: 0.6;
  font-size: 11px;
}
</style>
