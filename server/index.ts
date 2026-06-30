// server/index.ts
// Colyseus-Bootstrap (ADR-016): startet einen Node-Prozess, registriert den festen
// MatchRoom und lauscht auf einem Port.
//
// Asset-Topologie (ADR-016 §C):
//   - Dev:  `npm run dev` startet Vite; Vite serviert den Vue+Pixi-Client und proxyt
//           den WebSocket-/Matchmake-Verkehr auf diesen Colyseus-Port. Dieser Prozess
//           serviert dann KEINE statischen Assets.
//   - Prod: der gebaute Client (dist/client) wird von DIESEM Prozess statisch ausgeliefert.
//
// Dieser Prozess hängt Colyseus an einen eigenen http.Server, damit derselbe Server in
// Prod auch die statischen Assets ausliefern kann. server/ darf server/sim importieren,
// aber kein Pixi/DOM.

import http from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from 'colyseus';
import { MatchRoom, MATCH_ROOM_NAME } from './room/MatchRoom.js';

const PORT = Number(process.env.PORT ?? 2567);
const IS_PROD = process.env.NODE_ENV === 'production';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** Gebauter Client (vite build → dist/client), relativ zu server/. */
const CLIENT_DIST = path.resolve(__dirname, '../dist/client');

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
};

/**
 * Statisches Ausliefern der gebauten Client-Assets (nur Prod). Im Dev übernimmt Vite das
 * Serving via Proxy — hier wird dann nur ein schlichter Hinweis zurückgegeben.
 */
function serveStatic(req: http.IncomingMessage, res: http.ServerResponse): void {
  if (!IS_PROD || !existsSync(CLIENT_DIST)) {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Distant Orders server (dev): client is served by Vite. Run `npm run dev`.');
    return;
  }

  const urlPath = decodeURIComponent((req.url ?? '/').split('?')[0] ?? '/');
  const relative = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  let filePath = path.resolve(CLIENT_DIST, relative);

  // Pfad-Traversal verhindern: aufgelöster Pfad muss innerhalb von CLIENT_DIST liegen.
  if (!filePath.startsWith(CLIENT_DIST)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  // SPA-Fallback: unbekannte Routen → index.html.
  if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
    filePath = path.resolve(CLIENT_DIST, 'index.html');
  }

  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, { 'content-type': CONTENT_TYPES[ext] ?? 'application/octet-stream' });
  createReadStream(filePath).pipe(res);
}

const httpServer = http.createServer(serveStatic);

const gameServer = new Server({ server: httpServer });

gameServer.define(MATCH_ROOM_NAME, MatchRoom);

gameServer
  .listen(PORT)
  .then(() => {
    console.log(`[server] Colyseus listening on :${PORT} (room "${MATCH_ROOM_NAME}", prod=${IS_PROD})`);
  })
  .catch((err) => {
    console.error('[server] failed to start:', err);
    process.exit(1);
  });
