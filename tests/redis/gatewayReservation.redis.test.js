import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { applyOwnerProductEntitlement } from '../../src/gateway/ownerProductEntitlement.js';
import { ADMIT_LUA } from '../../src/gateway/fast/fastStore.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let redis;
vi.mock('../../src/redis/client.js', () => ({ getRedis: () => redis }));

import {
  finalizeGatewayReservation,
  getGatewayReservationRemainingMs,
  reserveGatewayQuota,
} from '../../src/redis/gatewayReservation.js';

// Run against a dedicated local Redis 7 fixture via GATEWAY_TEST_REDIS_URL.
const testRedisUrl = process.env.GATEWAY_TEST_REDIS_URL;

function reservationInput(overrides = {}) {
  return {
    accountEmail: `reservation-${randomUUID()}@example.test`,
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

describe.skipIf(!testRedisUrl)('gateway reservation in Redis', () => {
  beforeAll(async () => {
    const url = new URL(testRedisUrl);
    if (url.protocol !== 'redis:' || url.hostname !== '127.0.0.1' || !url.port) {
      throw new Error('Set GATEWAY_TEST_REDIS_URL to a dedicated Redis fixture on 127.0.0.1 with an explicit port');
    }
    redis = new Redis(testRedisUrl, { connectTimeout: 1000, maxRetriesPerRequest: 0, retryStrategy: () => null });
    await redis.ping();
  });

  afterAll(() => redis?.disconnect());

  it('allows repeated owner product usage while charging counters and preserving concurrency, replay, downgrade and shared caps', async () => {
    const owner = { valid: true, role: 'owner', product: 'web', accountId: 'a'.repeat(24), verifiedAccountId: 'a'.repeat(24) };
    const input = reservationInput({ limits: { requests: 1, tokens: 10, concurrent: 1 } });
    const unlimited = applyOwnerProductEntitlement(input, owner);
    const first = await reserveGatewayQuota(unlimited);
    expect(first.allowed).toBe(true);
    await expect(reserveGatewayQuota({ ...unlimited, reservationId: 'second' })).resolves.toEqual({ allowed: false, reason: 'concurrent' });
    await expect(finalizeGatewayReservation({ ...unlimited, leaseToken: first.leaseToken })).resolves.toBe(true);
    await expect(reserveGatewayQuota(unlimited)).resolves.toEqual({ allowed: false, reason: 'replayed' });
    const secondInput = { ...unlimited, reservationId: 'second' };
    const second = await reserveGatewayQuota(secondInput);
    expect(second.allowed).toBe(true);
    await expect(finalizeGatewayReservation({ ...secondInput, leaseToken: second.leaseToken })).resolves.toBe(true);
    // Role downgrade sees the same charged usage; no quota reset or fabricated usage.
    const downgraded = { ...input, reservationId: 'third', limits: { requests: 2, tokens: 100, concurrent: 1 } };
    await expect(reserveGatewayQuota(downgraded)).resolves.toEqual({ allowed: false, reason: 'requests' });

    const shared = applyOwnerProductEntitlement(reservationInput({
      sharedAccountQuota: { mode: 'enforce', requests: 1, tokens: 100 },
    }), owner);
    const allowed = await reserveGatewayQuota(shared);
    expect(allowed.allowed).toBe(true);
    await finalizeGatewayReservation({ ...shared, leaseToken: allowed.leaseToken });
    await expect(reserveGatewayQuota({ ...shared, reservationId: 'second' })).resolves.toEqual({ allowed: false, reason: 'requests' });
  });

  it('keeps fast-path owner counting, concurrency and numeric safeguards in the shared Lua script', async () => {
    const owner = { valid: true, role: 'owner', product: 'flow', accountId: 'a'.repeat(24), verifiedAccountId: 'a'.repeat(24) };
    const input = applyOwnerProductEntitlement(reservationInput({ limits: { requests: 1, tokens: 10, concurrent: 1 } }), owner);
    const prefix = 'test-owner-fast-' + randomUUID();
    const quota = prefix + ':quota', concurrent = prefix + ':concurrent';
    await redis.set(quota, '5,100', 'EX', 30);
    async function admit() {
      const suffix = randomUUID();
      return redis.eval(ADMIT_LUA, 6, quota, concurrent, prefix+':reserve:'+suffix,
        prefix+':idem:'+suffix, prefix+':record:'+suffix, prefix+':ready',
        input.units.requests, input.units.tokens, input.units.concurrent,
        input.limits.requests, input.limits.tokens, input.limits.concurrent,
        input.quotaTtlSeconds, input.leaseTtlSeconds, randomUUID(), suffix, 'hash',
        Date.now(), 30, '{}', '0');
    }
    expect(await admit()).toEqual([1, 'reserved']);
    expect(await redis.get(quota)).toBe('6,110');
    expect(await admit()).toEqual([0, 'concurrent']);
    await redis.del(concurrent);
    await redis.set(quota, '9007199254740991,100', 'EX', 30);
    await expect(admit()).rejects.toThrow('Gateway quota counter overflow');
    expect(await redis.get(quota)).toBe('9007199254740991,100');
  });

  it('admits parallel reservations only within budget and keeps replay markers after release', async () => {
    const input = reservationInput({ limits: { requests: 1, tokens: 50, concurrent: 3 } });
    const candidates = Array.from({ length: 8 }, (_, i) => ({ ...input, reservationId: `parallel-${i}` }));
    const results = await Promise.all(candidates.map(reserveGatewayQuota));
    const admittedIndex = results.findIndex(result => result.allowed);
    expect(results.filter(result => result.allowed)).toHaveLength(1);
    expect(results.filter(result => result.reason === 'requests')).toHaveLength(7);

    const admitted = candidates[admittedIndex];
    const release = { ...admitted, leaseToken: results[admittedIndex].leaseToken };
    const remaining = await getGatewayReservationRemainingMs(release);
    expect(remaining).toBeGreaterThan(0);
    expect(remaining).toBeLessThanOrEqual(admitted.leaseTtlSeconds * 1000);
    await expect(getGatewayReservationRemainingMs({ ...release, leaseToken: randomUUID() })).resolves.toBe(0);
    await expect(reserveGatewayQuota(admitted)).resolves.toEqual({ allowed: false, reason: 'replayed' });
    await expect(finalizeGatewayReservation(release)).resolves.toBe(true);
    await expect(getGatewayReservationRemainingMs(release)).resolves.toBe(0);
    await expect(finalizeGatewayReservation(release)).resolves.toBe(false);
    await expect(reserveGatewayQuota(admitted)).resolves.toEqual({ allowed: false, reason: 'replayed' });
    await expect(reserveGatewayQuota({ ...input, reservationId: 'new' })).resolves.toEqual({ allowed: false, reason: 'requests' });
  });

  it('expires staggered weighted leases separately and does not charge denied reservations', async () => {
    const first = reservationInput({
      limits: { requests: 3, tokens: 30, concurrent: 3 },
      units: { requests: 1, tokens: 10, concurrent: 2 },
      leaseTtlSeconds: 2,
    });
    const second = {
      ...first, reservationId: 'second', leaseTtlSeconds: 10, units: { ...first.units, concurrent: 1 },
    };
    const third = { ...first, reservationId: 'third', leaseTtlSeconds: 10 };
    const firstLease = await reserveGatewayQuota(first);
    await expect(reserveGatewayQuota(second)).resolves.toMatchObject({ allowed: true });
    await expect(reserveGatewayQuota(third)).resolves.toEqual({ allowed: false, reason: 'concurrent' });

    await vi.waitFor(async () => {
      await expect(reserveGatewayQuota(third)).resolves.toMatchObject({ allowed: true });
    }, { timeout: 4000, interval: 50 });

    await expect(finalizeGatewayReservation({ ...first, leaseToken: firstLease.leaseToken })).resolves.toBe(false);
    await expect(reserveGatewayQuota({
      ...second, reservationId: 'overflow', limits: { ...first.limits, requests: 4, tokens: 40 },
    })).resolves.toEqual({ allowed: false, reason: 'concurrent' });
  });

  it('ignores late release of an expired generation even if the reservation ID is reused', async () => {
    const input = reservationInput({ quotaTtlSeconds: 1, leaseTtlSeconds: 1 });
    const original = await reserveGatewayQuota(input);

    const replacement = await vi.waitFor(async () => {
      const result = await reserveGatewayQuota({ ...input, quotaTtlSeconds: 30, leaseTtlSeconds: 10 });
      expect(result.allowed).toBe(true);
      return result;
    }, { timeout: 3000, interval: 50 });

    expect(replacement.leaseToken).not.toBe(original.leaseToken);
    await expect(getGatewayReservationRemainingMs({ ...input, leaseToken: original.leaseToken })).resolves.toBe(0);
    await expect(finalizeGatewayReservation({ ...input, leaseToken: original.leaseToken })).resolves.toBe(false);
    await expect(finalizeGatewayReservation({ ...input, leaseToken: replacement.leaseToken })).resolves.toBe(true);
  });
});
