// client/ui/ackSignal.ts
// Reine, framework-/DOM-freie Entscheidungslogik für die Ack/Nack-Warnung (E2/DIS-85).
//
// Stille Erfolge (DIS-A-12/DIS-A-36 §Ack/Nack): ein Ack erzeugt KEINE UI. NUR ein Nack
// (Verlust/Ablehnung eines Befehls) zeigt eine dezente Warnung. Diese Datei kapselt genau
// jene Ja/Nein-Entscheidung als reinen Wert-Test (kein echtes DOM-Layout) — AckToast.vue
// konsumiert sie. Bewusst hier statt in der SFC, damit sie unter dem Node-Env-vitest ohne
// Vue-Transform testbar bleibt.
//
// WICHTIG (CLAUDE.md / ADR-016): `client/` importiert NIE `server/sim`. Die Server-Payload-Form
// (MatchRoom `failureMessage`, kind:'nack') wird hier als clientseitiger STRUKTURTYP gespiegelt,
// NICHT importiert.

/**
 * Vom Server über den Seitenkanal `client.send('ack', …)` empfangenes Quittungs-Signal.
 * Der Server sendet AUSSCHLIESSLICH Fehlschläge (`kind:'nack'`); Acks bleiben still und
 * werden gar nicht erst gesendet. Der `kind`-Diskriminator bleibt dennoch defensiv ausgewertet,
 * damit ein (unerwartetes) Ack-Signal niemals eine Warnung auslöst.
 */
export type AckMessage =
  | { kind: 'nack'; target?: number; atNode?: number }
  | { kind: 'ack'; target?: number; atNode?: number };

/**
 * Ob ein empfangenes Ack/Nack-Signal eine dezente Warnung auslösen soll. NUR `nack`
 * (Verlust/Ablehnung) warnt; `ack` (stiller Erfolg) und alles Unbekannte/Fehlerhafte
 * lösen NICHTS aus. Reiner Prädikat-Wert, kein Seiteneffekt.
 */
export function shouldWarn(message: unknown): boolean {
  if (typeof message !== 'object' || message === null) return false;
  return (message as { kind?: unknown }).kind === 'nack';
}

/**
 * Baut den kurzen, zurückhaltenden Warntext für ein Nack-Signal. Bewusst knapp und
 * unaufdringlich (kein Log-Eintrag, kein Stacktrace). Liefert null, wenn das Signal keine
 * Warnung verdient (Ack/Unbekanntes) — dann zeigt AckToast nichts.
 */
export function warningText(message: unknown): string | null {
  if (!shouldWarn(message)) return null;
  return 'Befehl nicht zugestellt';
}
