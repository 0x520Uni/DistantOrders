<script setup lang="ts">
// client/ui/AckToast.vue
// Dezente, kurz sichtbare Warnung bei Befehls-Verlust/-Ablehnung (E2/DIS-85).
//
// Stille Erfolge (DIS-A-12/DIS-A-36 §Ack/Nack): ein Ack erzeugt KEINE UI. NUR ein Nack
// (Verlust/Ablehnung eines Befehls) zeigt diese zurückhaltende, NICHT modale Warnung — kurz
// eingeblendet, dann automatisch ausgeblendet. KEIN Event-Log-Panel (das ist I1), kein
// Erfolgston, kein Bestätigungsdialog: ausschließlich der Befehls-Fehler-Hinweis.
//
// Der Server reicht Nacks aus dem Routing (A3) über den Seitenkanal `client.send('ack', …)`
// NUR an den befehlenden Client weiter (MatchRoom.sendCommandFailures). Diese Komponente
// abonniert ihn am Room-Handle und entscheidet über `shouldWarn` (rein, ackSignal.ts), ob
// überhaupt etwas erscheint.
//
// WICHTIG (CLAUDE.md / ADR-016): `client/` importiert NIE `server/sim`. Pixi/Sim sind hier tabu.

import { onBeforeUnmount, ref, watch } from 'vue';
import type { Room } from 'colyseus.js';
import { shouldWarn, warningText } from './ackSignal';

const props = defineProps<{
  /** Verbundenes Room-Handle (oder null, solange/falls kein Join) — Quelle des 'ack'-Kanals. */
  room: Room | null;
}>();

/** Aktuell angezeigter Warntext (null = nichts sichtbar). */
const text = ref<string | null>(null);

/** Auto-Ausblende-Timer; vor jedem neuen Hinweis und beim Unmount aufgeräumt. */
let hideTimer: ReturnType<typeof setTimeout> | null = null;

/** Dauer der dezenten Einblendung in ms (kurz, unaufdringlich). */
const VISIBLE_MS = 4000;

/** Reagiert auf ein eingehendes Ack/Nack-Signal: NUR Nack zeigt eine kurze Warnung. */
function onAckSignal(message: unknown): void {
  const warn = warningText(message);
  // Stiller Erfolg / Unbekanntes: nichts anzeigen, bestehende Warnung NICHT zurücksetzen.
  if (warn === null || !shouldWarn(message)) return;
  text.value = warn;
  if (hideTimer !== null) clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    text.value = null;
    hideTimer = null;
  }, VISIBLE_MS);
}

let detach: (() => void) | null = null;

/** (Re)Abonniert den 'ack'-Seitenkanal am aktuellen Room-Handle (idempotent je Room). */
function bind(room: Room | null): void {
  detach?.();
  detach = null;
  if (room === null) return;
  // colyseus.js: onMessage liefert eine Abmelde-Funktion zurück.
  const off = room.onMessage('ack', onAckSignal);
  detach = typeof off === 'function' ? off : null;
}

// Room kommt async vom Parent (App.vue) → bei Verfügbarkeit/Wechsel neu binden.
watch(() => props.room, (room) => bind(room), { immediate: true });

onBeforeUnmount(() => {
  detach?.();
  detach = null;
  if (hideTimer !== null) {
    clearTimeout(hideTimer);
    hideTimer = null;
  }
});
</script>

<template>
  <!-- Zurückhaltend, NICHT modal: kleine Einblendung unten-mittig, kein Overlay/Dimmer. -->
  <transition name="ack-toast-fade">
    <div v-if="text !== null" class="ack-toast" role="status" data-testid="ack-toast">
      {{ text }}
    </div>
  </transition>
</template>

<style scoped>
.ack-toast {
  position: absolute;
  bottom: 18px;
  left: 50%;
  transform: translateX(-50%);
  padding: 6px 12px;
  border-radius: 4px;
  border: 1px solid #6a3a2a;
  background: rgba(40, 18, 12, 0.86);
  color: #ffd2c2;
  font: 12px/1.3 system-ui, sans-serif;
  pointer-events: none;
  z-index: 30;
  white-space: nowrap;
}

.ack-toast-fade-enter-active,
.ack-toast-fade-leave-active {
  transition: opacity 0.25s ease;
}

.ack-toast-fade-enter-from,
.ack-toast-fade-leave-to {
  opacity: 0;
}
</style>
