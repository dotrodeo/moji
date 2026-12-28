import { afterEach, describe, expect, it, vi } from 'vitest';

describe('env', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each([
    'dev-insecure-secret-change-me', // the fallback in env.ts and docker-compose.yml
    'change-me-to-a-long-random-string', // .env.example, copied and never edited
  ])('refuses to start in production with the published secret %s', async (secret) => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('SESSION_SECRET', secret);
    vi.resetModules();
    await expect(import('./env.js')).rejects.toThrow(/real secret in production/);
  });

  it('starts in production with a real secret', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('SESSION_SECRET', 'a-real-secret-of-reasonable-length');
    vi.resetModules();
    const { env } = await import('./env.js');
    expect(env.isProd).toBe(true);
  });

  it('keeps guess-miss logging off unless asked for', async () => {
    vi.stubEnv('LOG_GUESS_MISSES', '');
    vi.resetModules();
    expect((await import('./env.js')).env.logGuessMisses).toBe(false);
    vi.stubEnv('LOG_GUESS_MISSES', 'true');
    vi.resetModules();
    expect((await import('./env.js')).env.logGuessMisses).toBe(true);
  });
});
