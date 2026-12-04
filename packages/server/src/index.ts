/**
 * Server entrypoint: HTTP + Socket.IO. In production this single process also
 * serves the built React client (single-container deploy behind a Cloudflare
 * Tunnel). In development the client runs on Vite (:5173) and proxies here.
 */
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { existsSync } from 'node:fs';
import express from 'express';
import { Server } from 'socket.io';
import type {
  ClientToServerEvents,
  InterServerEvents,
  ServerToClientEvents,
  SocketData,
} from '@moji/shared';
import { env } from './env.js';
import { db } from './db/client.js';
import { migrateAndSeed } from './db/bootstrap.js';
import { ContentProvider } from './content/ContentProvider.js';
import { InMemoryRoomStore } from './rooms/RoomStore.js';
import { SocketIoBroadcaster } from './realtime/Broadcaster.js';
import { RoomManager } from './rooms/RoomManager.js';
import { registerSocketHandlers } from './realtime/handlers.js';
import { MAX_MESSAGE_BYTES } from './realtime/validate.js';
import { serveClientShell } from './realtime/clientShell.js';
import { persistCompletedGame } from './persistence.js';
import { weeklyStats } from './stats.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_DIST = process.env.CLIENT_DIST ?? path.resolve(__dirname, '../../client/dist');

/**
 * Response headers for every request. Deliberately no script/style/font CSP:
 * the shell loads Google Fonts and there's no browser in this repo's checks to
 * prove a stricter policy doesn't break the page. These directives can't affect
 * what the page loads; they stop it being framed (clickjacking), an injected
 * <base> or <object>, and forms posting elsewhere.
 */
function securityHeaders(_req: express.Request, res: express.Response, next: express.NextFunction) {
  res.setHeader(
    'Content-Security-Policy',
    "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'",
  );
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  // Production is only ever served over HTTPS (Cloudflare). Not includeSubDomains:
  // other hosts on the same domain aren't this app's to decide for.
  if (env.isProd) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  next();
}

async function main() {
  const app = express();
  app.disable('x-powered-by');
  app.use(securityHeaders);
  const httpServer = createServer(app);

  const corsOrigin = env.isProd
    ? env.publicOrigin
    : [env.publicOrigin, 'http://localhost:5173', 'http://127.0.0.1:5173'];

  const io = new Server<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>(
    httpServer,
    {
      cors: { origin: corsOrigin, methods: ['GET', 'POST'] },
      // Socket.IO's default is 1 MB per message. Nothing legitimate comes close
      // to this, and anything stored in a room is fanned out to every player.
      maxHttpBufferSize: MAX_MESSAGE_BYTES,
    },
  );

  // Database: apply migrations + seed content on boot (non-fatal).
  if (env.autoMigrate) await migrateAndSeed();

  // Content (reads from the DB; falls back to the bundled set if unavailable).
  const content = new ContentProvider(db);
  await content.load();

  // Seams + manager
  const store = new InMemoryRoomStore();
  const broadcaster = new SocketIoBroadcaster(io);
  const manager = new RoomManager(store, broadcaster, content, persistCompletedGame);
  registerSocketHandlers(io, manager);
  setInterval(() => {
    const closed = manager.sweepIdleRooms();
    if (closed) console.log(`[rooms] closed ${closed} idle room(s)`);
  }, 5 * 60_000).unref();

  // Health + simple ops endpoints
  app.get('/healthz', (_req, res) => res.json({ ok: true, rooms: store.count() }));

  // Public counters for the landing page. Cached in-process; a DB outage
  // returns nulls rather than an error, because a stat must never be the
  // reason the front page fails to render.
  app.get('/api/stats', async (_req, res) => {
    res.set('Cache-Control', 'public, max-age=300');
    res.json(await weeklyStats());
  });

  // Serve the built client (production single-container). In dev, Vite serves it.
  if (existsSync(CLIENT_DIST)) {
    serveClientShell(app, {
      dir: CLIENT_DIST,
      publicOrigin: env.publicOrigin,
      playerCount: (code) => {
        const room = store.get(code);
        return room
          ? room.getSnapshot().players.filter((p) => p.role === 'player').length
          : null;
      },
    });
    console.log(`[http] serving client from ${CLIENT_DIST}`);
  } else {
    console.log('[http] no client build found; run the Vite dev server for the UI.');
  }

  httpServer.listen(env.port, () => {
    console.log(`[moji] listening on :${env.port} (${env.nodeEnv})`);
  });
}

// Backstop for anything that escapes a handler or a timer. Node's default is to
// exit, and for this server that is the worse failure: every room lives in this
// process's memory, so exiting ends every game in progress, and a restart
// re-runs migrations. One bad message or one broken room must not do that to
// everyone else. Log loudly and stay up. Real fixes go at the source (see
// realtime/handlers.ts); this only stops the blast radius being the whole site.
process.on('uncaughtException', (err) => {
  console.error('[fatal] uncaught exception (server kept running):', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[fatal] unhandled promise rejection (server kept running):', reason);
});

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
