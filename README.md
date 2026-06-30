# Distant Orders

Space RTS prototype. Core mechanic: **all information is delayed** by communication latency
across your station network.

---

## Quick Start (Dev)

```bash
npm install
npm run dev          # starts Vite client (port 5173) + vite-node server (port 3001)
```

Open **two browser tabs** at `http://localhost:5173`. Each tab auto-joins as one player.
The match starts once both slots are filled.

---

## How to Play (Phase 1)

| Action | How |
|--------|-----|
| **Select a unit** | Click near it on the canvas |
| **Move selected ship** | Click a destination on the canvas |
| **Build a mining drone** | Click **Build Drone** in the HUD (costs 50 iron) |
| **View iron store** | Check station iron counter in HUD |

Your station starts with **100 iron**. Mining drones autonomously mine asteroids and
return iron. Combat ships attack enemies on sight (weapon range 80 world-units).

**Win condition:** destroy the enemy station. Match auto-resets 3 s after a winner is set.

---

## Running Tests

```bash
npm run typecheck    # TypeScript type-check (tsc --noEmit)
npm test             # Vitest unit suite
npm run test:e2e     # Playwright E2E (builds + starts prod server on port 3001)
```

### E2E prerequisites (first time only)

```bash
npx playwright install
```

The E2E suite auto-starts the production server. It asserts:
1. Auto-join → 2 stations + asteroids appear
2. Build-drone click → mining drone visible
3. Mining loop → station iron grows
4. Ship navigates to enemy station → hp drops → winner set
5. Auto-reset → fresh match, 2 stations again

---

## Architecture

```
Vue + Pixi.js  ←WS→  Colyseus Room  ←→  pure-TS Sim (60 Hz fixed tick, server-only)
```

Shared truth (stations, asteroids) → Colyseus schema, visible to all clients.
Mobile units (drones, ships) → per-player intel side-channel (`client.send('intel', …)`).
Phase 2 will add communication latency to the intel channel; the schema seam stays unchanged.
