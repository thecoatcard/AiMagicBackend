import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

let redis;
vi.mock('../../src/redis/client.js', () => ({ getRedis: () => redis }));

import {
  enableGatewayQuotaRecovery,
  finalizeGatewayReservation,
  reserveGatewayQuota,
} from '../../src/redis/gatewayReservation.js';

// Run against a dedicated local Redis 7 fixture via GATEWAY_TEST_REDIS_URL.
const testRedisUrl = process.env.GATEWAY_TEST_REDIS_URL;

/** Same contract as src/db/gatewayQuotaJournal.js, kept in memory. */
function memoryJournal() {
  const rows = new Map();
  return {
    rows,
    record: vi.fn(async e => {
      if (rows.has(e.id)) return false;
      const reservedAt = new Date();
      const quotaExpiresAt = new Date(reservedAt.getTime() + e.quotaTtlSeconds * 1000);
      const leaseExpiresAt = new Date(reservedAt.getTime() + e.leaseTtlSeconds * 1000);
      rows.set(e.id, {
        account_email: e.accountEmail, installation_id: e.installationId, product: e.product,
        reservation_id: e.reservationId, units: e.units, reserved_at: reservedAt,
        quota_expires_at: quotaExpiresAt, lease_expires_at: leaseExpiresAt,
        retain_until: new Date(Math.max(quotaExpiresAt, leaseExpiresAt)),
        attempt: e.attempt,
        ...(e.leaseToken && { lease_token: e.leaseToken }),
      });
      return true;
    }),
    discard: vi.fn(async (id, attempt) => { if (rows.get(id)?.attempt === attempt) rows.delete(id); }),
    release: vi.fn(async id => { const row = rows.get(id); if (row) row.released_at = new Date(); }),
    listActive: vi.fn(async now => [...rows.values()].filter(row => row.retain_until > now)),
  };
}

function input(overrides = {}) {
  return {
    accountEmail: `recovery-${randomUUID()}@example.test`,
    installationId: 'installation',
    product: 'web',
    reservationId: 'first',
    limits: { requests: 10, tokens: 200, concurrent: 3 },
    units: { requests: 1, tokens: 10, concurrent: 1 },
    quotaTtlSeconds: 30,
    leaseTtlSeconds: 10,
    ...overrides,
  };
}

describe.skipIf(!testRedisUrl)('gateway quota recovery after Redis loss', () => {
  let journal;
  let disable;

  beforeAll(async () => {
    const url = new URL(testRedisUrl);
    if (url.protocol !== 'redis:' || url.hostname !== '127.0.0.1' || !url.port) {
      throw new Error('Set GATEWAY_TEST_REDIS_URL to a dedicated Redis fixture on 127.0.0.1 with an explicit port');
    }
    // A separate logical database keeps flushdb from touching tests running in parallel.
    redis = new Redis(new URL('/13', testRedisUrl).href, { connectTimeout: 1000, maxRetriesPerRequest: 0, retryStrategy: () => null });
    await redis.ping();
  });

  beforeEach(async () => {
    await redis.flushdb();
    journal = memoryJournal();
    disable = enableGatewayQuotaRecovery(journal);
  });

  afterEach(() => disable());
  afterAll(() => redis?.disconnect());

  it('refuses to trust an empty Redis until it is rebuilt, then keeps counted requests', async () => {
    const base = input({ limits: { requests: 2, tokens: 200, concurrent: 3 } });
    expect((await reserveGatewayQuota({ ...base, reservationId: 'a' })).allowed).toBe(true);
    expect((await reserveGatewayQuota({ ...base, reservationId: 'b' })).allowed).toBe(true);

    await redis.flushdb(); // failover to an instance with no quota state
    const third = await reserveGatewayQuota({ ...base, reservationId: 'c' });
    expect(third).toEqual({ allowed: false, reason: 'requests' });
    expect(await redis.exists('gateway:ready:v2')).toBe(1);
  });

  it('does not count denied reservations after recovery', async () => {
    const base = input({ limits: { requests: 10, tokens: 15, concurrent: 3 } });
    expect((await reserveGatewayQuota({ ...base, reservationId: 'a' })).allowed).toBe(true);
    expect(await reserveGatewayQuota({ ...base, reservationId: 'b' })).toEqual({ allowed: false, reason: 'tokens' });

    await redis.flushdb();
    const small = { ...base, reservationId: 'c', units: { requests: 1, tokens: 5, concurrent: 1 } };
    expect((await reserveGatewayQuota(small)).allowed).toBe(true);
    expect(await reserveGatewayQuota({ ...base, reservationId: 'd', units: { ...small.units, tokens: 1 } }))
      .toEqual({ allowed: false, reason: 'tokens' });
  });

  it('restores live concurrency leases but not finalized ones', async () => {
    const base = input({ limits: { requests: 10, tokens: 200, concurrent: 1 } });
    const first = await reserveGatewayQuota({ ...base, reservationId: 'a' });
    await redis.flushdb();
    expect(await reserveGatewayQuota({ ...base, reservationId: 'b' })).toEqual({ allowed: false, reason: 'concurrent' });

    expect(await finalizeGatewayReservation({ ...base, reservationId: 'a', leaseToken: first.leaseToken })).toBe(true);
    await redis.flushdb();
    expect((await reserveGatewayQuota({ ...base, reservationId: 'c' })).allowed).toBe(true);
  });

  it('keeps the replay marker so a retried reservation is not counted twice', async () => {
    const base = input({ limits: { requests: 1, tokens: 200, concurrent: 3 } });
    const original = await reserveGatewayQuota(base);
    expect(original.allowed).toBe(true);
    await redis.flushdb();
    expect(await reserveGatewayQuota(base)).toEqual({ allowed: false, reason: 'replayed' });
    expect(await reserveGatewayQuota({ ...base, reservationId: 'another' })).toEqual({ allowed: false, reason: 'requests' });
    expect(await finalizeGatewayReservation({ ...base, leaseToken: original.leaseToken })).toBe(true);
  });

  it('lets the exact lease token be finalized after recovery', async () => {
    const base = input({ limits: { requests: 10, tokens: 200, concurrent: 1 } });
    const first = await reserveGatewayQuota(base);
    await redis.flushdb();
    expect((await reserveGatewayQuota({ ...base, reservationId: 'other' })).reason).toBe('concurrent');
    expect(await finalizeGatewayReservation({ ...base, leaseToken: first.leaseToken })).toBe(true);
    expect((await reserveGatewayQuota({ ...base, reservationId: 'after' })).allowed).toBe(true);
  });

  it('rebuilds a returning Redis that still has an old ready key and stale counters', async () => {
    const base = input({ limits: { requests: 2, tokens: 200, concurrent: 3 } });
    expect((await reserveGatewayQuota({ ...base, reservationId: 'a' })).allowed).toBe(true);
    const stale = await redis.dump(`gateway:quota:v2:${encodeURIComponent(base.accountEmail)}:installation:web`);
    expect(stale).toBeTruthy();

    // The process moves to another instance and later back to this one.
    const other = new Redis(new URL('/10', testRedisUrl).href, { connectTimeout: 1000, maxRetriesPerRequest: 0, retryStrategy: () => null });
    const home = redis;
    try {
      await other.flushdb();
      redis = other;
      expect((await reserveGatewayQuota({ ...base, reservationId: 'b' })).allowed).toBe(true);
      redis = home; // home still has its ready key and counted only 'a'
      expect(await redis.exists('gateway:ready:v2')).toBe(1);
      expect(await reserveGatewayQuota({ ...base, reservationId: 'c' })).toEqual({ allowed: false, reason: 'requests' });
    } finally {
      redis = home;
      await other.flushdb();
      other.disconnect();
    }
  });

  it('recovers once for many parallel reservations and fails closed if the journal is down', async () => {
    const base = input({ limits: { requests: 100, tokens: 1000, concurrent: 100 } });
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => reserveGatewayQuota({ ...base, reservationId: `p-${i}` })));
    expect(results.every(result => result.allowed)).toBe(true);
    expect(journal.listActive).toHaveBeenCalledTimes(1);

    await redis.flushdb();
    journal.listActive.mockRejectedValueOnce(new Error('mongo down'));
    await expect(reserveGatewayQuota({ ...base, reservationId: 'down' })).rejects.toThrow('mongo down');
    expect(await redis.exists('gateway:ready:v2')).toBe(0);
  });
});
