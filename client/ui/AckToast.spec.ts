// client/ui/AckToast.spec.ts
// DIS-85 (E2): Ack/Nack-Basis-UI — dezente Warnung NUR bei Verlust/Ablehnung (Nack),
// stille Erfolge bei Ack.
//
// Reiner Wert-/Komponenten-Logik-Test (kein echtes DOM-Layout): geprüft wird die
// Entscheidungslogik, die AckToast.vue treibt — `shouldWarn`/`warningText` aus
// `ackSignal.ts`. Ein simuliertes Nack/Verlust-Signal löst den Hinweis aus; ein Ack
// (oder Unbekanntes) zeigt nichts. Die SFC selbst hängt diese Logik nur an den
// 'ack'-Seitenkanal — die Ja/Nein-Entscheidung lebt hier testbar.
//
// `client/` importiert NIE `server/sim`: die Server-Wire-Form (kind:'nack') ist als
// clientseitiger Strukturtyp gespiegelt.

import { describe, expect, it } from 'vitest';
import { shouldWarn, warningText } from './ackSignal.js';

/** Server-Wire-Form eines Befehls-Fehler-Signals (MatchRoom `failureMessage`). */
function nack(target = 7, atNode = 3) {
  return { kind: 'nack' as const, target, atNode };
}

/** Hypothetisches Ack-Signal (Server sendet es real NIE; defensiver Gegentest). */
function ack(target = 7, atNode = 3) {
  return { kind: 'ack' as const, target, atNode };
}

describe('AckToast-Entscheidungslogik (DIS-85)', () => {
  it('zeigt eine dezente Warnung bei Nack/Verlust', () => {
    expect(shouldWarn(nack())).toBe(true);
    expect(warningText(nack())).toBeTypeOf('string');
    expect(warningText(nack())).not.toBe('');
  });

  it('zeigt NICHTS bei Ack (stiller Erfolg)', () => {
    expect(shouldWarn(ack())).toBe(false);
    expect(warningText(ack())).toBeNull();
  });

  it('zeigt NICHTS bei unbekannten/fehlerhaften Signalen', () => {
    expect(shouldWarn(null)).toBe(false);
    expect(shouldWarn(undefined)).toBe(false);
    expect(shouldWarn({})).toBe(false);
    expect(shouldWarn({ kind: 'report' })).toBe(false);
    expect(shouldWarn('nack')).toBe(false);
    expect(warningText({})).toBeNull();
  });
});
