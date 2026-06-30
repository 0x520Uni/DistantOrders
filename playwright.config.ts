// playwright.config.ts
// Playwright E2E-Konfiguration für den Phase-1-Slice-Akzeptanztest (DIS-69).
// Der webServer-Block startet den kombinierten Prod-Server (vite build → Node-Serve über
// vite-node, ADR-016) und wartet auf dessen HTTP-URL — kein manuelles Server-Setup nötig.
//
// Architektur (ADR-016 §C Prod):
//   1. `vite build` baut den Vue+Pixi-Client nach dist/client.
//   2. `vite-node server/index.ts` startet Colyseus im Prod-Modus (NODE_ENV=production):
//      serviert dist/client statisch (SPA-Fallback) UND öffnet den WebSocket-Room.
//   → Client und WebSocket laufen auf demselben Port — kein Vite-Dev-Proxy nötig.

import { defineConfig } from '@playwright/test';

const E2E_PORT = 3001;
const BASE_URL = `http://localhost:${E2E_PORT}`;

export default defineConfig({
  testDir: 'e2e',
  timeout: 300_000,
  expect: { timeout: 60_000 },
  use: {
    baseURL: BASE_URL,
    headless: true,
  },
  webServer: {
    // build:start: vite build (client) → dann Prod-Server auf E2E_PORT via npm run start
    command: `npm run build && npm run start`,
    env: {
      NODE_ENV: 'production',
      PORT: String(E2E_PORT),
    },
    url: BASE_URL,
    reuseExistingServer: !process.env['CI'],
    timeout: 120_000,
  },
});
