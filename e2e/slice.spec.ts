// e2e/slice.spec.ts
// Phase-1-Slice-Akzeptanz (DIS-69): Playwright E2E gegen window.__matchState.
//
// Beobachtungs-Schnittstelle: AUSSCHLIESSLICH window.__matchState (DIS-68-Hook).
// Keine internen Sim-Imports, keine Canvas-Pixel-Prüfungen.
//
// Ablauf:
//   1. Seite laden → Auto-Join → entityCountsByKind.station === 2, asteroids > 0
//   2. Build-Drohne-Klick → miningDrone-Anzahl steigt (120 Ticks ≈ 2 s @ 60 Hz)
//   3. Über Zeit wächst store.iron (Mining-Loop liefert Eisen zurück)
//   4. Eigenes combatShip navigiert zur Gegnerstation → hp sinkt → winner wird gesetzt
//   5. Auto-Reset: winner → null, frische Entities, station === 2

import { test, expect, type Page } from '@playwright/test';

/** Arena-Radius in Weltkoordinaten (gespiegelt aus server/sim/config.ts MAP.R). */
const ARENA_RADIUS = 2000;

/** Spawn-Radius in Weltkoordinaten (0.8 * ARENA_RADIUS, aus config.ts). */
const SPAWN_RADIUS = ARENA_RADIUS * 0.8; // 1600

/** MatchStateMirror-Form (aus client/net/commands.ts — nicht importiert). */
interface MatchStateMirror {
  tick: number;
  entityCountsByKind: Record<string, number>;
  /** Lager-Eisen je Stations-Entity-Id. */
  store: Record<string, number>;
  winner: number | null;
  /** Eigene Kampfschiffe mit Weltkoordinaten (für E2E-Navigation). */
  ownShips?: Array<{ id: number; x: number; y: number }>;
}

/** Liest window.__matchState aus dem Browser. Gibt null zurück, wenn noch nicht gesetzt. */
async function getMatchState(page: Page): Promise<MatchStateMirror | null> {
  return page.evaluate(
    () => (window as unknown as Record<string, unknown>)['__matchState'] as MatchStateMirror | null ?? null,
  );
}

/** Summiert das Eisen aller Stationen im store. */
function totalIron(store: Record<string, number>): number {
  return Object.values(store).reduce((sum, v) => sum + v, 0);
}

/**
 * Berechnet Viewport-Koordinaten für einen Weltpunkt.
 * Spiegelt die Kamera-Fit-Formel aus PixiStage.vue:
 *   scale = min(vw, vh) / (2 * ARENA_RADIUS)
 *   screen = (vw/2 + worldX * scale, vh/2 + worldY * scale)
 */
function worldToScreen(
  worldX: number,
  worldY: number,
  vw: number,
  vh: number,
): { x: number; y: number } {
  const scale = Math.min(vw, vh) / (2 * ARENA_RADIUS);
  return { x: Math.round(vw / 2 + worldX * scale), y: Math.round(vh / 2 + worldY * scale) };
}

// ---------------------------------------------------------------------------

test('Phase-1-Slice: Auto-Join → Mining → Kampf → Sieg → Reset', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/');

  // ===== Phase 1: Auto-Join — station === 2, asteroids > 0 =====
  await expect
    .poll(
      () => getMatchState(page).then((s) => s?.entityCountsByKind?.['station'] ?? 0),
      { timeout: 20_000, message: 'Auto-Join: station === 2 erwartet' },
    )
    .toBe(2);

  const stateAfterJoin = await getMatchState(page);
  expect(stateAfterJoin).not.toBeNull();
  expect(stateAfterJoin!.entityCountsByKind['asteroid'] ?? 0).toBeGreaterThan(0);
  expect(stateAfterJoin!.winner).toBeNull();

  // ===== Phase 2: Build-Drohne → miningDrone-Anzahl steigt =====
  // Station startet mit 100 Eisen (mapgen.ts DIS-69-Startbedingung); Bau kostet 50, dauert 120 Ticks ≈ 2 s.
  const buildDroneBtn = page.locator('[data-testid="build-drone"]');
  await expect(buildDroneBtn).toBeEnabled({ timeout: 15_000 });
  await buildDroneBtn.click();

  await expect
    .poll(
      () => getMatchState(page).then((s) => s?.entityCountsByKind?.['miningDrone'] ?? 0),
      { timeout: 15_000, message: 'miningDrone >= 1 nach Build-Klick erwartet' },
    )
    .toBeGreaterThanOrEqual(1);

  // ===== Phase 3: Mining-Loop — store.iron wächst =====
  // Nach dem Bau (50 Eisen abgezogen) hat die Station ~50 Eisen.
  // Die Drohne fährt zum nächsten Asteroiden, mined und entlädt; dabei steigt store.iron.
  // Drohnen-Speed=1.5 wu/tick, Cargocap=50, miningRate=2/tick.
  // Konservative Wartezeit: 90 s.
  const ironAfterBuild = totalIron((await getMatchState(page))?.store ?? {});

  await expect
    .poll(
      () => getMatchState(page).then((s) => totalIron(s?.store ?? {})),
      {
        timeout: 90_000,
        intervals: [3_000, 3_000, 5_000, 5_000],
        message: `store.iron muss über ${ironAfterBuild} steigen (Mining-Loop)`,
      },
    )
    .toBeGreaterThan(ironAfterBuild);

  // ===== Phase 4: Kampf — eigenes combatShip → gegnerische Station =====
  // Mit 2 Spielern spawnt Spieler 1 bei (cos(0)×R, sin(0)×R) = (+SPAWN_RADIUS, 0) und
  // Spieler 2 bei (cos(π)×R, sin(π)×R) = (-SPAWN_RADIUS, 0). Das eigene Schiff startet
  // nahe der eigenen Station; wir senden einen Move-Command direkt zur Gegnerseite.
  //
  // Schritt A: Schiff auswählen (Klick nahe eigener Spawn bei +SPAWN_RADIUS)
  const { width: vw, height: vh } = page.viewportSize() ?? { width: 1280, height: 720 };

  // 8 Einheitsvektoren für Spawn-Scanpunkte (mit 3 Radii-Faktoren)
  const dirs: [number, number][] = [
    [1, 0], [0, 1], [-1, 0], [0, -1],
    [0.707, 0.707], [-0.707, 0.707], [0.707, -0.707], [-0.707, -0.707],
  ];

  const selectionBadge = page.locator('[data-testid="selection"]');
  let shipSelected = false;

  outer:
  for (const radiusFactor of [1.0, 0.85, 1.1]) {
    for (const [dx, dy] of dirs) {
      const pt = worldToScreen(dx * SPAWN_RADIUS * radiusFactor, dy * SPAWN_RADIUS * radiusFactor, vw, vh);
      await page.mouse.click(pt.x, pt.y);
      await page.waitForTimeout(120);
      if (await selectionBadge.isVisible().catch(() => false)) {
        shipSelected = true;
        break outer;
      }
    }
  }

  expect(shipSelected, 'combatShip muss per Canvas-Klick auswählbar sein (Badge erscheint)').toBe(true);

  // Schritt B: Schiff zur gegnerischen Station schicken — EIN Move-Command.
  // Der Hook berechnet die Gegner-Position aus der aktuellen Schiff-Richtung (antipodal auf
  // r=1600). Nach dem ersten Command das Schiff sich bewegen lassen — KEIN weiterer Command,
  // da das Schiff sonst (nach Ankunft bei der feindlichen Station) umgekehrt wird.
  // Reisezeit: ~25 s, Kampf bis Sieg: ~62.5 s → Gesamtpuffer 150 s.
  await page.evaluate(
    () => { (window as unknown as Record<string, () => void>)['__testSendMoveToEnemy']?.(); },
  );

  // Warte auf Sieger: 150 s Budget, alle 2 s pollen.
  const winnerDeadline = Date.now() + 150_000;
  let winnerFound = false;
  while (Date.now() < winnerDeadline) {
    const s = await getMatchState(page);
    if ((s?.winner ?? null) !== null) { winnerFound = true; break; }
    await page.waitForTimeout(2_000);
  }


  const stateWithWinner = await getMatchState(page);
  expect(stateWithWinner!.winner).not.toBeNull();
  expect(stateWithWinner!.winner).toBeGreaterThan(0);

  // ===== Phase 5: Auto-Reset — winner → null, station === 2 =====
  // WICHTIG: `s?.winner` kann `null` (kein Sieger, d.h. Reset abgeschlossen) oder
  // eine TeamId sein. `?? 'pending'` würde null (no winner) auch als pending behandeln —
  // daher explizite null-Prüfung auf `s` selbst.
  await expect
    .poll(
      () => getMatchState(page).then((s) => (s == null ? 'pending' : s.winner)),
      { timeout: 15_000, intervals: [500], message: 'Auto-Reset: winner → null' },
    )
    .toBeNull();

  await expect
    .poll(
      () => getMatchState(page).then((s) => s?.entityCountsByKind?.['station'] ?? 0),
      { timeout: 10_000, message: 'Auto-Reset: station === 2 nach Reset' },
    )
    .toBe(2);

  // Optionaler Screenshot (nicht Akzeptanz-kritisch, für visuellen Smoke-Check)
  await page.screenshot({
    path: 'Artifacts/build-runner/phase1-vertical-slice/e2e-post-reset.png',
    fullPage: false,
  }).catch(() => { /* Screenshot-Fehler sind nicht blockierend. */ });
});
