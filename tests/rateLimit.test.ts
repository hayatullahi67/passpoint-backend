import type { Options } from 'express-rate-limit';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/lib/prisma.js';
import { DatabaseRateLimitStore } from '../src/middleware/rateLimiters.js';
import { resetDatabase } from './helpers.js';

function store(name: string, windowMs: number) {
  const created = new DatabaseRateLimitStore(name);
  created.init({ windowMs } as Options);
  return created;
}

afterAll(() => prisma.$disconnect());

describe('request counters kept in the database', () => {
  beforeEach(resetDatabase);

  it('counts every request from one address, even when they arrive together', async () => {
    const login = store('login', 60_000);
    const results = await Promise.all(Array.from({ length: 10 }, () => login.increment('10.0.0.1')));
    expect(results.map((result) => result.totalHits).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect((await login.increment('10.0.0.1')).totalHits).toBe(11);
  });

  it('keeps addresses and groups of routes apart', async () => {
    const login = store('login', 60_000);
    const gate = store('gate', 60_000);
    await login.increment('10.0.0.1');
    await login.increment('10.0.0.1');
    expect((await login.increment('10.0.0.2')).totalHits).toBe(1);
    expect((await gate.increment('10.0.0.1')).totalHits).toBe(1);
  });

  it('is shared between copies of the API', async () => {
    await store('login', 60_000).increment('10.0.0.1');
    expect((await store('login', 60_000).increment('10.0.0.1')).totalHits).toBe(2);
  });

  it('starts again once the window has ended', async () => {
    const login = store('login', 60_000);
    await login.increment('10.0.0.1');
    await login.increment('10.0.0.1');
    await prisma.rateLimit.updateMany({ data: { resetAt: BigInt(Date.now() - 1000) } });

    const next = await login.increment('10.0.0.1');
    expect(next.totalHits).toBe(1);
    expect(next.resetTime!.getTime()).toBeGreaterThan(Date.now() + 50_000);
  });

  it('can forget an address', async () => {
    const login = store('login', 60_000);
    await login.increment('10.0.0.1');
    await login.resetKey('10.0.0.1');
    expect((await login.increment('10.0.0.1')).totalHits).toBe(1);
  });
});
