import { describe, expect, it } from 'vitest';
import { RateLimiter, clientNetwork } from './rateLimit.js';

describe('RateLimiter', () => {
  it('allows up to the limit within the window, per key', () => {
    const rl = new RateLimiter(3, 1000);
    expect([1, 2, 3, 4].map(() => rl.allow('a', 0))).toEqual([true, true, true, false]);
    expect(rl.allow('b', 0)).toBe(true);
  });

  it('allows again once old hits leave the window', () => {
    const rl = new RateLimiter(2, 1000);
    rl.allow('a', 0);
    rl.allow('a', 500);
    expect(rl.allow('a', 900)).toBe(false);
    expect(rl.allow('a', 1001)).toBe(true); // the hit at 0 has expired
  });

  it('prunes keys with nothing left in the window', () => {
    const rl = new RateLimiter(1, 1000, 2);
    rl.allow('a', 0);
    rl.allow('b', 0);
    rl.allow('c', 5000); // over maxKeys: a and b are stale and go
    expect(rl.size()).toBe(1);
  });
});

describe('clientNetwork', () => {
  it('gives every address in an IPv6 /64 the same key', () => {
    const key = clientNetwork('2001:db8:1:2::1');
    expect(key).toBe('2001:db8:1:2::/64');
    expect(clientNetwork('2001:0DB8:0001:0002:aaaa:bbbb:cccc:dddd')).toBe(key);
    expect(clientNetwork('2001:db8:1:3::1')).not.toBe(key);
  });

  it('expands :: wherever it falls', () => {
    expect(clientNetwork('::1')).toBe('0:0:0:0::/64');
    expect(clientNetwork('2001:db8::')).toBe('2001:db8:0:0::/64');
    expect(clientNetwork('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
  });

  it('keeps IPv4 whole, mapped or not, and passes through anything else', () => {
    expect(clientNetwork('203.0.113.7')).toBe('203.0.113.7');
    expect(clientNetwork('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(clientNetwork('unknown')).toBe('unknown');
  });
});
