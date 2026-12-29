import { readFileSync } from 'node:fs';
import path from 'node:path';
import express from 'express';
import { landingMeta, normalizeRoomCode, renderShell, roomMeta } from './og.js';
import { RateLimiter, clientNetwork, cloudflareIp } from './rateLimit.js';

/**
 * Live room lookups per client per minute. The card says whether a code is a
 * real room, so without a limit it is a way around the one on joining: walk the
 * code space here, then join what you find. Past it the page still loads, with
 * the generic card.
 */
export const ROOM_CARDS_PER_MINUTE = 60;

export interface ClientShellOptions {
  /** The built client directory (holds index.html and the hashed assets). */
  dir: string;
  /** Origin the Open Graph tags point at. */
  publicOrigin: string;
  /** Players seated in a live room, or null when no such room exists. */
  playerCount: (code: string) => number | null;
}

/**
 * Serve the built client: static assets, then the HTML shell with Open Graph
 * tags stamped in for the page being opened.
 */
export function serveClientShell(app: express.Express, opts: ClientShellOptions): void {
  const cardLimiter = new RateLimiter(ROOM_CARDS_PER_MINUTE, 60_000);
  const shell = readFileSync(path.join(opts.dir, 'index.html'), 'utf8');

  // `index: false` matters: without it express.static answers `/` with the
  // raw file and never reaches the handlers below, so the landing page would
  // ship whatever origin is hard-coded in the shell.
  app.use(express.static(opts.dir, { index: false }));

  // A room link is the game's only marketing surface — give the crawler a
  // card with the live player count on it. Registered BEFORE the catch-all.
  app.get('/r/:code', (req, res) => {
    const code = normalizeRoomCode(req.params.code);
    const who = clientNetwork(cloudflareIp(req.headers) ?? req.socket.remoteAddress ?? 'unknown');
    const players = code && cardLimiter.allow(who) ? opts.playerCount(code) : null;
    // The count is live and rooms are short-lived, so this must not be cached
    // anywhere — a CDN holding "4 players waiting" for a room that ended an
    // hour ago is worse than no card at all.
    res.set('Cache-Control', 'no-store');
    res.type('html').send(renderShell(shell, roomMeta(opts.publicOrigin, code, players)));
  });

  // Every other path is a client route. `/{*splat}` rather than `/*splat`: the
  // braces make the wildcard optional, so `/` itself lands here too.
  app.get('/{*splat}', (_req, res) => {
    res.type('html').send(renderShell(shell, landingMeta(opts.publicOrigin)));
  });
}
