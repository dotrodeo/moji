/**
 * The HTTP side of the shell rewrite: which paths get which card. og.test.ts
 * covers what a card says; this covers that each path reaches it, which is
 * what a router upgrade or a reordered route breaks without any test noticing.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ROOM_CARDS_PER_MINUTE, serveClientShell } from './clientShell.js';

const SHELL = `<!doctype html>
<html lang="en">
  <head>
    <title>Moji</title>
    <meta property="og:title" content="RAW SHELL" />
    <meta property="og:url" content="https://raw.example/" />
  </head>
  <body><div id="root"></div></body>
</html>`;

const ORIGIN = 'https://moji.test';

let dir: string;
let server: Server;
let base: string;

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'moji-shell-'));
  writeFileSync(path.join(dir, 'index.html'), SHELL);
  mkdirSync(path.join(dir, 'assets'));
  writeFileSync(path.join(dir, 'assets', 'app.js'), 'console.log("app")');

  const app = express();
  serveClientShell(app, {
    dir,
    publicOrigin: ORIGIN,
    playerCount: (code) => (code === 'KCBX8' ? 3 : null),
  });
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

const get = (p: string) => fetch(`${base}${p}`);

describe('serveClientShell', () => {
  it('stamps the landing card on / instead of serving the raw file', async () => {
    const res = await get('/');
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/text\/html/);
    expect(html).not.toContain('RAW SHELL');
    expect(html).toContain(`content="${ORIGIN}/"`);
  });

  it('stamps the landing card on client routes, nested ones included', async () => {
    for (const p of ['/solo', '/some/deep/path']) {
      const res = await get(p);
      expect(res.status, p).toBe(200);
      expect(await res.text(), p).toContain(`content="${ORIGIN}/"`);
    }
  });

  it('gives a live room link its own uncached card', async () => {
    const res = await get('/r/kcbx8');
    const html = await res.text();
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(html).toContain('Join room KCBX8 on Moji');
    expect(html).toContain('3 players waiting.');
  });

  it('falls back to the generic card for a room that is not live', async () => {
    const html = await (await get('/r/ZZZZZ')).text();
    expect(html).not.toContain('Join room');
    expect(html).toContain(`content="${ORIGIN}/r/ZZZZZ"`);
  });

  it('stops saying which rooms are live to a client walking codes', async () => {
    const from = (ip: string) =>
      fetch(`${base}/r/KCBX8`, { headers: { 'cf-connecting-ip': ip } }).then((r) => r.text());
    for (let i = 0; i < ROOM_CARDS_PER_MINUTE; i++) {
      expect(await from('203.0.113.7')).toContain('3 players waiting.');
    }
    expect(await from('203.0.113.7')).not.toContain('Join room');
    expect(await from('203.0.113.8')).toContain('3 players waiting.');
  });

  it('serves built assets as files', async () => {
    const res = await get('/assets/app.js');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('console.log("app")');
  });
});
