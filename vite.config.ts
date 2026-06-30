import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";

// Dev topology (ADR-016 §C): the Vite dev server serves the Vue + Pixi client;
// Colyseus runs as a separate process (default port 2567). Colyseus attaches its
// WebSocket to the server ROOT, and colyseus.js connects the WS on a root path —
// a Vite WS proxy on a fixed sub-path does not reliably catch it. The client
// therefore connects DIRECTLY to the Colyseus endpoint in dev (see
// client/net/colyseusClient.ts, `import.meta.env.DEV` → http://localhost:2567).
// Colyseus matchmaking sends permissive CORS headers, so cross-port works.
// Prod builds static assets that the Colyseus process itself serves (same origin).

export default defineConfig({
  root: "client",
  plugins: [vue()],
  build: {
    outDir: "../dist/client",
    emptyOutDir: true,
  },
});
