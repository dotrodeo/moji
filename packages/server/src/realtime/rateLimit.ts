import { isIP } from 'node:net';

/**
 * Collapse an address to what one client controls. An IPv4 address stands for
 * itself; an IPv6 client is normally handed a whole /64, so keying on the full
 * address would let it pick a fresh key (and a fresh limit) for every request.
 */
export function clientNetwork(address: string): string {
  const ip = address.replace(/%.*$/, '');
  if (isIP(ip) !== 6) return address;
  const mapped = /(\d+\.\d+\.\d+\.\d+)$/.exec(ip); // ::ffff:203.0.113.7
  if (mapped) return mapped[1]!;
  const [head = '', tail] = ip.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const zeros = tail === undefined ? 0 : 8 - left.length - right.length;
  const groups = [...left, ...Array<string>(zeros).fill('0'), ...right];
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}

/** The visitor's address as Cloudflare reports it, if this came through the tunnel. */
export function cloudflareIp(headers: Record<string, string | string[] | undefined>): string | undefined {
  const header = headers['cf-connecting-ip'];
  return (Array.isArray(header) ? header[0] : header) || undefined;
}

/**
 * A fixed-size sliding-window limiter: at most `limit` hits per key within
 * `windowMs`. In-memory, like room state, so it resets on restart — fine for
 * a single process whose only job here is to stop one client scripting the
 * creation of thousands of rooms or walking the room-code space.
 */
export class RateLimiter {
  private hits = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxKeys = 10_000,
  ) {}

  /** Record a hit for `key`; false when that key is over its limit. */
  allow(key: string, now = Date.now()): boolean {
    const cutoff = now - this.windowMs;
    const recent = (this.hits.get(key) ?? []).filter((t) => t > cutoff);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > this.maxKeys) this.prune(now);
    return true;
  }

  /** Drop keys with no hits left in the window, so the map can't grow forever. */
  prune(now = Date.now()): void {
    const cutoff = now - this.windowMs;
    for (const [key, times] of this.hits) {
      if (!times.some((t) => t > cutoff)) this.hits.delete(key);
    }
  }

  size(): number {
    return this.hits.size;
  }
}
