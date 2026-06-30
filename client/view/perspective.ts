// client/view/perspective.ts
// Clientseitiger Perspektiv-Zustand (Dev-Overlay, DIS-73). Reines UI-/Render-Anliegen:
// "welcher Intel-Strom wird gerendert" — Spieler 1, Spieler 2 oder Observer (keine Verzögerung).
//
// Dies ist NUR ein Umschalt-Zustand + Subscribe-Hook. KEINE Sim-/Spiel-Logik, KEIN Netz-Routing:
// das echte Observer-/Per-Player-Routing liefern spätere Tickets (D1/J1), die diesen Zustand
// lesen. Bewusst framework-frei (kein Vue-Import), damit sowohl die Vue-UI als auch die Netz-/
// View-Schicht (`net/`, `view/`) ihn konsumieren können, ohne aneinander zu koppeln.
//
// WICHTIG (CLAUDE.md / ADR-016): `client/` importiert NIE `server/sim`.

/**
 * Gewählte Render-Perspektive. `player` zielt über `playerId` auf einen konkreten Intel-Strom;
 * `observer` rendert die ungefilterte Beobachter-Sicht (kein per-Spieler-Intel, keine Verzögerung).
 */
export type Perspective =
  | { mode: 'player'; playerId: number }
  | { mode: 'observer' };

/** Standard-Perspektive beim Start: Spieler 1 (playerId 0). */
const DEFAULT_PERSPECTIVE: Perspective = { mode: 'player', playerId: 0 };

type Listener = (p: Perspective) => void;

/**
 * Prozessweiter Perspektiv-Store. Hält den aktuellen Umschalt-Zustand und benachrichtigt
 * Abonnenten bei Änderung. Die UI (DevOverlay) setzt; die View-/Netz-Schicht liest/abonniert.
 */
export class PerspectiveStore {
  private current: Perspective = DEFAULT_PERSPECTIVE;
  private readonly listeners = new Set<Listener>();

  /** Aktuell gewählte Perspektive. */
  get(): Perspective {
    return this.current;
  }

  /** Setzt die Perspektive und benachrichtigt Abonnenten (no-op bei identischer Wahl). */
  set(p: Perspective): void {
    if (samePerspective(this.current, p)) return;
    this.current = p;
    for (const l of this.listeners) l(p);
  }

  /** Bequemer Setter: konkreter Spieler-Intel-Strom. */
  setPlayer(playerId: number): void {
    this.set({ mode: 'player', playerId });
  }

  /** Bequemer Setter: ungefilterte Beobachter-Sicht. */
  setObserver(): void {
    this.set({ mode: 'observer' });
  }

  /** Registriert einen Listener; gibt eine Abmelde-Funktion zurück. */
  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

/** Strukturvergleich zweier Perspektiven (für No-op-Erkennung beim Setzen). */
function samePerspective(a: Perspective, b: Perspective): boolean {
  if (a.mode !== b.mode) return false;
  if (a.mode === 'player' && b.mode === 'player') return a.playerId === b.playerId;
  return true;
}

/** Prozessweiter Perspektiv-Store (ein Client je Tab). */
export const perspectiveStore = new PerspectiveStore();
