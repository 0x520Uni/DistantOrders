// client/view/perspective.spec.ts
// Reiner Wert-Test (kein DOM/Vue) des Perspektiv-Stores (DIS-73, F-034). Prüft den Default,
// die No-op-Erkennung bei identischer Wahl, das Benachrichtigen bei echter Änderung und das
// Abmelden. `client/` importiert NIE `server/sim`.

import { describe, it, expect, vi } from 'vitest';
import { PerspectiveStore, type Perspective } from './perspective.js';

describe('PerspectiveStore (DIS-73 / F-034)', () => {
  it('defaults to player 0', () => {
    const store = new PerspectiveStore();
    expect(store.get()).toEqual<Perspective>({ mode: 'player', playerId: 0 });
  });

  it('set to an equal value is a no-op (listener NOT called)', () => {
    const store = new PerspectiveStore();
    const listener = vi.fn();
    store.subscribe(listener);

    // Identisch zum Default (mode+playerId gleich) → keine Änderung, kein Listener-Aufruf.
    store.set({ mode: 'player', playerId: 0 });

    expect(listener).not.toHaveBeenCalled();
    expect(store.get()).toEqual<Perspective>({ mode: 'player', playerId: 0 });
  });

  it('set to a different value calls the listener once with the new value', () => {
    const store = new PerspectiveStore();
    const listener = vi.fn();
    store.subscribe(listener);

    store.set({ mode: 'observer' });

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith<[Perspective]>({ mode: 'observer' });
    expect(store.get()).toEqual<Perspective>({ mode: 'observer' });
  });

  it('distinguishes two player perspectives by playerId (not a no-op)', () => {
    const store = new PerspectiveStore();
    const listener = vi.fn();
    store.subscribe(listener);

    store.set({ mode: 'player', playerId: 1 });

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenLastCalledWith<[Perspective]>({ mode: 'player', playerId: 1 });
  });

  it('unsubscribe stops further notifications', () => {
    const store = new PerspectiveStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);

    store.set({ mode: 'observer' }); // 1 Aufruf
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    store.set({ mode: 'player', playerId: 0 }); // nach Abmeldung: kein Aufruf mehr
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
