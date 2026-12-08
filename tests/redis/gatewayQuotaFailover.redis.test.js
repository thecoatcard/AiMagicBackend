import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

let redis;
vi.mock('../../src/redis/client.js', () => ({ getRedis: () => redis }));

import {
  enableGatewayQuotaRecovery,
  finalizeGatewayReservation,
  getGatewayReservationRemainingMs,
  reserveGatewayQuota,
} from '../../src/redis/gatewayReservation.js';
import { SHARED_HOUR_MS, sharedAccountQuotaKey } from '../../src/gateway/sharedAccountQuota.js';

// Needs two independent local Redis 7 fixtures. Instance one is the active
// Redis before the failover and instance two is the empty one after it.
const primaryUrl = process.env.GATEWAY_TEST_REDIS_URL;
const failoverUrl = process.env.GATEWAY_TEST_FAILOVER_REDIS_URL;

function checkFixtureUrl(value, name) {
  const url = new URL(value);
  if (url.protocol !== 'redis:' || url.hostname !== '127.0.0.1' || !url.port) {
    throw new Error(`Set ${name} to a dedicated Redis fixture on 127.0.0.1 with an explicit port`);
  }
}

/** Same contract as src/db/gatewayQuotaJournal.js, kept in memory. */
function memoryJournal() {
  const rows = new Map();
  return {
    listActive: vi.fn(async now => [...rows.values()].filter(row => row.retain_until > now)),
    record: async e => {
      const existing = rows.get(e.id);
      if (existing) {
        existing.attempt = e.attempt;
        if (e.leaseToken) existing.lease_token = e.leaseToken;
        return;
      }
      const reservedAt = new Date();
      const quotaExpiresAt = new Date(reservedAt.getTime() + e.quotaTtlSeconds * 1000);
      const leaseExpiresAt = new Date(reservedAt.getTime() + e.leaseTtlSeconds * 1000);
      rows.set(e.id, {
        account_email: e.accountEmail, installation_id: e.installationId, product: e.product,
        reservation_id: e.reservationId, units: e.units, reserved_at: reservedAt,
        shared_account_quota: e.sharedAccountQuota === true,
        shared_account_bucket: e.sharedQuotaBucket,
        quota_expires_at: quotaExpiresAt, lease_expires_at: leaseExpiresAt,
        retain_until: new Date(Math.max(quotaExpiresAt, leaseExpiresAt)),
        attempt: e.attempt,
        ...(e.leaseToken && { lease_token: e.leaseToken }),
      });
    },
    discard: async (id, attempt) => { if (rows.get(id)?.attempt === attempt) rows.delete(id); },
    release: async id => { const row = rows.get(id); if (row) row.released_at = new Date(); },
  };
}

function input(overrides = {}) {
  return {
    accountEmail: `failover-${randomUUID()}@example.test`,
    installationId: 'installation',
    product: 'web',
    reservationId: 'first',
    limits: { requests: 4, tokens: 1000, concurrent: 3 },
    units: { requests: 1, tokens: 10, concurrent: 1 },
    quotaTtlSeconds: 30,
    leaseTtlSeconds: 10,
    ...overrides,
  };
}

describe.skipIf(!primaryUrl || !failoverUrl)('gateway quota recovery across two Redis instances', () => {
  let first;
  let second;
  let journal;
  let disable;

  beforeAll(async () => {
    checkFixtureUrl(primaryUrl, 'GATEWAY_TEST_REDIS_URL');
    checkFixtureUrl(failoverUrl, 'GATEWAY_TEST_FAILOVER_REDIS_URL');
    if (new URL(primaryUrl).port === new URL(failoverUrl).port) {
      throw new Error('The two Redis fixtures must be different instances');
    }
    // Logical database 8 keeps flushdb away from db 0 and from the sibling suites that use db 9.
    const options = { db: 8, connectTimeout: 1000, maxRetriesPerRequest: 0, retryStrategy: () => null };
    first = new Redis(primaryUrl, options);
    second = new Redis(failoverUrl, options);
    await Promise.all([first.ping(), second.ping()]);
  });

  beforeEach(async () => {
    await Promise.all([first.flushdb(), second.flushdb()]);
    redis = first;
    journal = memoryJournal();
    disable = enableGatewayQuotaRecovery(journal);
  });

  afterEach(() => disable());
  afterAll(() => Promise.allSettled([first?.disconnect(), second?.disconnect()]));

  it('preserves one account balance across products on failover and failback', async () => {
    const base = input({ sharedAccountQuota: { mode: 'enforce', requests: 2, tokens: 100 } });
    expect(await reserveGatewayQuota(base)).toMatchObject({ allowed: true });
    redis = second;
    expect(await reserveGatewayQuota({ ...base, product: 'api', installationId: 'api-account' }))
      .toMatchObject({ allowed: true });
    redis = first;
    expect(await reserveGatewayQuota({ ...base, product: 'flow', installationId: 'another-app' }))
      .toMatchObject({ allowed: false, reason: 'requests' });
    expect(await first.get(sharedAccountQuotaKey(base.accountEmail))).toMatch(/^\d+,2,20$/);
  });

  it('journals the Redis hour when the application clock still reports the prior hour', async () => {
    const base = input({ sharedAccountQuota: { mode: 'enforce', requests: 1, tokens: 100 } });
    const realNow = Date.now;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() - SHARED_HOUR_MS);
    try {
      expect(await reserveGatewayQuota(base)).toMatchObject({ allowed: true });
    } finally {
      clock.mockRestore();
    }
    const [bucket] = (await first.get(sharedAccountQuotaKey(base.accountEmail))).split(',');
    const records = await journal.listActive(new Date());
    expect(records).toHaveLength(1);
    expect(records[0].shared_account_bucket).toBe(Number(bucket));
    redis = second;
    expect(await reserveGatewayQuota({ ...base, reservationId: 'retry-next-installation', installationId: 'different' }))
      .toMatchObject({ allowed: false, reason: 'requests' });
    expect(await second.get(sharedAccountQuotaKey(base.accountEmail))).toBe(bucket + ',1,10');
  });

  it('rebuilds counters, leases and replay markers on the empty instance without over-admitting', async () => {
    const base = input();
    const a = await reserveGatewayQuota({ ...base, reservationId: 'a' });
    const b = await reserveGatewayQuota({ ...base, reservationId: 'b' });
    const c = await reserveGatewayQuota({ ...base, reservationId: 'c' });
    expect([a, b, c].map(r => r.allowed)).toEqual([true, true, true]);
    expect(await finalizeGatewayReservation({ ...base, reservationId: 'b', leaseToken: b.leaseToken })).toBe(true);

    // Failover: the active client now points at an instance that has seen nothing.
    redis = second;
    expect(await second.dbsize()).toBe(0);
    const calls = journal.listActive.mock.calls.length;

    // Limit is 4 requests: only one more fits, and the replay must be recognised.
    const results = await Promise.all([
      reserveGatewayQuota({ ...base, reservationId: 'd' }),
      reserveGatewayQuota({ ...base, reservationId: 'e' }),
      reserveGatewayQuota({ ...base, reservationId: 'a' }),
    ]);
    expect(journal.listActive.mock.calls.length - calls).toBe(1);
    expect(results.filter(r => r.allowed)).toHaveLength(1);
    expect(results[2]).toEqual({ allowed: false, reason: 'replayed' });
    const denied = results.filter(r => !r.allowed && r.reason !== 'replayed');
    expect(denied).toHaveLength(1);
    expect(denied[0].reason).toBe('requests');

    const [quotaKey] = await second.keys('gateway:quota:v2:*');
    expect(await second.get(quotaKey)).toBe('4,40');
    expect(await second.get('gateway:ready:v2')).toBe('1');
    expect(await second.keys('gateway:reservation:v2:*')).toHaveLength(4);
    // Live leases: a, c and the one new reservation. The finalized b stays out.
    const [leaseKey] = await second.keys('gateway:leases:v2:*');
    expect(await second.zcard(leaseKey)).toBe(3);

    // The original lease tokens still work, exactly once.
    expect(await getGatewayReservationRemainingMs({ ...base, reservationId: 'c', leaseToken: c.leaseToken })).toBeGreaterThan(0);
    expect(await finalizeGatewayReservation({ ...base, reservationId: 'a', leaseToken: a.leaseToken })).toBe(true);
    expect(await finalizeGatewayReservation({ ...base, reservationId: 'a', leaseToken: a.leaseToken })).toBe(false);
    expect(await finalizeGatewayReservation({ ...base, reservationId: 'b', leaseToken: b.leaseToken })).toBe(false);
    expect(await second.zcard(leaseKey)).toBe(2);
  });

  it('keeps the concurrency limit after failover for leases that are still live', async () => {
    const base = input({ limits: { requests: 10, tokens: 1000, concurrent: 2 } });
    expect((await reserveGatewayQuota({ ...base, reservationId: 'a' })).allowed).toBe(true);
    expect((await reserveGatewayQuota({ ...base, reservationId: 'b' })).allowed).toBe(true);

    redis = second;
    expect(await reserveGatewayQuota({ ...base, reservationId: 'c' })).toEqual({ allowed: false, reason: 'concurrent' });
  });

  it('does not trust a stale ready key when failing back to the first instance', async () => {
    const base = input({ limits: { requests: 3, tokens: 1000, concurrent: 10 } });
    expect((await reserveGatewayQuota({ ...base, reservationId: 'a' })).allowed).toBe(true);

    redis = second;
    expect((await reserveGatewayQuota({ ...base, reservationId: 'b' })).allowed).toBe(true);
    expect((await reserveGatewayQuota({ ...base, reservationId: 'c' })).allowed).toBe(true);

    // The first instance still holds its ready key and a counter of 1.
    redis = first;
    expect(await first.get('gateway:ready:v2')).toBe('1');
    expect(await reserveGatewayQuota({ ...base, reservationId: 'd' })).toEqual({ allowed: false, reason: 'requests' });
    const [quotaKey] = await first.keys('gateway:quota:v2:*');
    expect(await first.get(quotaKey)).toBe('3,30');
  });

  it('recovers once for many first requests on the new instance', async () => {
    const base = input({ limits: { requests: 100, tokens: 10_000, concurrent: 100 } });
    await reserveGatewayQuota({ ...base, reservationId: 'seed' });

    redis = second;
    const calls = journal.listActive.mock.calls.length;
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => reserveGatewayQuota({ ...base, reservationId: `r${i}` })),
    );
    expect(results.every(r => r.allowed)).toBe(true);
    expect(journal.listActive.mock.calls.length - calls).toBe(1);
    const [quotaKey] = await second.keys('gateway:quota:v2:*');
    expect(await second.get(quotaKey)).toBe('21,210');
  });
});
