import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

let redis;
vi.mock('../../../src/redis/client.js', () => ({ getRedis: () => redis }));
const mockAdmissions = vi.hoisted(() => ({
  create: vi.fn(), claim: vi.fn(), discard: vi.fn(), find: vi.fn(), adopt: vi.fn(),
}));
vi.mock('../../../src/gateway/executionIndexes.js', () => ({ ensureGatewayExecutionIndexes: vi.fn(async () => {}) }));
vi.mock('../../../src/db/admissions.js', async original => ({
  ...await original(),
  createOrGetAdmission: mockAdmissions.create,
  claimAdmissionReservationAndDispatch: mockAdmissions.claim,
  discardUnclaimedAdmission: mockAdmissions.discard,
  findGatewayAdmissionReplay: mockAdmissions.find,
  adoptGatewayFastReceipt: mockAdmissions.adopt,
}));

const { ADMIT_LUA, fastAdmit } = await import('../../../src/gateway/fast/fastStore.js');
const { enableGatewayQuotaRecovery, ensureGatewayQuotaReady, reserveGatewayQuota } = await import('../../../src/redis/gatewayReservation.js');
const { SHARED_HOUR_MS, sharedAccountQuotaKey } = await import('../../../src/gateway/sharedAccountQuota.js');

// Run against a dedicated local Redis 7 fixture via GATEWAY_TEST_REDIS_URL.
const testRedisUrl = process.env.GATEWAY_TEST_REDIS_URL;

function admit({ flag = '1', idem, requestId = randomUUID(), quota = 'q', requestLimit = 10, tokenLimit = 1000 } = {}) {
  return redis.eval(
    ADMIT_LUA, 6, quota, 'c', `r:${requestId}`, idem, `req:${requestId}`, 'gateway:ready:v2',
    1, 10, 1, requestLimit, tokenLimit, 2, 60, 30, randomUUID(), requestId, 'hash', Date.now(), 60, '{}', flag,
  );
}

describe.skipIf(!testRedisUrl)('ADMIT_LUA recovery guard', () => {
  beforeAll(async () => {
    const url = new URL(testRedisUrl);
    if (url.protocol !== 'redis:' || url.hostname !== '127.0.0.1' || !url.port) {
      throw new Error('Set GATEWAY_TEST_REDIS_URL to a dedicated Redis fixture on 127.0.0.1 with an explicit port');
    }
    redis = new Redis(new URL('/12', testRedisUrl).href, { connectTimeout: 1000, maxRetriesPerRequest: 0, retryStrategy: () => null });
    await redis.ping();
  });

  beforeEach(async () => {
    await redis.flushdb();
    mockAdmissions.create.mockReset().mockImplementation(async () => ({
      status: 'created', admission: { request_id: randomUUID(), state: 'ADMITTED', created_at: new Date() },
    }));
    mockAdmissions.find.mockReset().mockResolvedValue(null);
    mockAdmissions.claim.mockReset().mockResolvedValue({ status: 'transitioned' });
    mockAdmissions.discard.mockReset().mockResolvedValue(undefined);
    mockAdmissions.adopt.mockReset().mockImplementation(async (_, receipt) => ({
      request_id: receipt.requestId, payload_hash: receipt.payloadHash, state: receipt.state, created_at: new Date(receipt.createdMs),
    }));
  });
  afterAll(() => redis?.disconnect());

  it('refuses without the ready key and writes nothing', async () => {
    expect(await admit({ idem: 'idem-1' })).toEqual([0, 'recovering']);
    expect(await redis.exists('q', 'c', 'idem-1')).toBe(0);
  });

  it('admits once the ready key exists, and ignores it when the flag is 0', async () => {
    expect((await admit({ idem: 'idem-1', flag: '0' }))[0]).toBe(1);
    await redis.set('gateway:ready:v2', '1');
    expect((await admit({ idem: 'idem-2', quota: 'q2' }))[0]).toBe(1);
  });

  it('still returns the stored record for a replayed idempotency key', async () => {
    const first = randomUUID();
    expect((await admit({ idem: 'idem-1', flag: '0', requestId: first }))[0]).toBe(1);

    const replay = await admit({ idem: 'idem-1', flag: '1' });
    expect(replay[0]).toBe(2);
    expect(replay[1]).toBe(first);
  });

  it('bypasses disabled caps independently while still counting use and enforcing concurrency', async () => {
    const options = { flag: '0', requestLimit: 10, tokenLimit: 1000 };
    await redis.set('q', '10,1000', 'EX', 60);
    expect(await admit({ ...options, idem: 'requests', tokenLimit: 0 })).toEqual([0, 'requests']);
    expect(await admit({ ...options, idem: 'tokens', requestLimit: 0 })).toEqual([0, 'tokens']);
    const disabled = { ...options, requestLimit: 0, tokenLimit: 0 };
    expect(await admit({ ...disabled, idem: 'first' })).toEqual([1, 'reserved']);
    expect(await admit({ ...disabled, idem: 'second' })).toEqual([1, 'reserved']);
    expect(await admit({ ...disabled, idem: 'concurrency' })).toEqual([0, 'concurrent']);
    expect(await redis.get('q')).toBe('12,1020');
  });

  it('shares one shadow and enforced balance across durable app and fast API admissions', async () => {
    const accountEmail = 'shared@example.com';
    const reservation = {
      units: { requests: 1, tokens: 10, concurrent: 1 },
      limits: { requests: 1, tokens: 15, concurrent: 4 },
      quotaTtlSeconds: 3600,
      leaseTtlSeconds: 30,
      sharedAccountQuota: { mode: 'shadow', requests: 2, tokens: 20 },
    };
    const app = {
      ...reservation, accountEmail, product: 'flow', installationId: 'flow-install', reservationId: randomUUID(),
    };
    const api = {
      accountEmail, product: 'api', installationId: 'api-account', operation: 'api_generate',
      idempotencyKey: 'first', payload: { model: 'text_fast' },
    };
    expect(await reserveGatewayQuota(app)).toMatchObject({ allowed: true });
    expect(await reserveGatewayQuota(app)).toMatchObject({ allowed: false, reason: 'replayed' });
    expect(await fastAdmit({ request: api, reservation, maxProviderMs: 10_000 })).toMatchObject({ status: 'created' });
    const enforced = { ...reservation, sharedAccountQuota: { ...reservation.sharedAccountQuota, mode: 'enforce' } };
    expect(await fastAdmit({ request: api, reservation: enforced, maxProviderMs: 10_000 })).toMatchObject({ status: 'replayed' });
    expect(await fastAdmit({ request: { ...api, idempotencyKey: 'second' }, reservation: enforced, maxProviderMs: 10_000 }))
      .toMatchObject({ status: 'denied', reason: 'requests' });
    expect(await reserveGatewayQuota({
      ...app, ...enforced, sharedAccountQuota: { ...enforced.sharedAccountQuota, requests: 0 },
      installationId: 'another-app', reservationId: randomUUID(),
    })).toMatchObject({ allowed: false, reason: 'tokens' });
    expect(await reserveGatewayQuota({ ...app, ...enforced, accountEmail: 'other@example.com' })).toMatchObject({ allowed: true });
    expect(await redis.get(sharedAccountQuotaKey(accountEmail))).toMatch(/^\d+,2,20$/);
    expect(await redis.pttl(sharedAccountQuotaKey(accountEmail))).toBeGreaterThan(0);
  });

  it('restores the shared counter from journal entries without merging product leases', async () => {
    const accountEmail = 'shared@example.com';
    const now = new Date();
    const base = {
      account_email: accountEmail,
      units: { requests: 1, tokens: 10, concurrent: 1 },
      reserved_at: now, quota_expires_at: new Date(+now + 3600000),
      lease_expires_at: new Date(+now + 30000),
      retain_until: new Date(+now + 3600000), shared_account_quota: true,
    };
    const journal = {
      listActive: async () => [
        { ...base, product: 'flow', installation_id: 'flow', reservation_id: randomUUID() },
        { ...base, product: 'api', installation_id: 'api', reservation_id: randomUUID() },
        { ...base, product: 'interview', installation_id: 'live', reservation_id: randomUUID(), shared_account_quota: false },
      ],
    };
    const disable = enableGatewayQuotaRecovery(journal);
    try {
      await ensureGatewayQuotaReady();
      expect(await redis.get(sharedAccountQuotaKey(accountEmail))).toMatch(/^\d+,2,20$/);
      expect(await redis.zcard('gateway:leases:v2:shared%40example.com:flow:flow')).toBe(1);
      expect(await redis.zcard('gateway:leases:v2:shared%40example.com:api:api')).toBe(1);
    } finally {
      disable();
    }
  });

  it('retries fast admission in the Redis hour without counting it twice', async () => {
    const accountEmail = 'fast-boundary@example.com';
    const realNow = Date.now;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() - SHARED_HOUR_MS);
    let admitted;
    try {
      admitted = await fastAdmit({
        request: { accountEmail, product: 'api', installationId: 'api-account', operation: 'api_generate',
          idempotencyKey: 'at-hour-reset', payload: { model: 'text_fast' } },
        reservation: {
          units: { requests: 1, tokens: 10, concurrent: 1 },
          limits: { requests: 5, tokens: 100, concurrent: 4 },
          quotaTtlSeconds: 3600, leaseTtlSeconds: 30,
          sharedAccountQuota: { mode: 'enforce', requests: 5, tokens: 100 },
        },
        maxProviderMs: 10000,
      });
    } finally {
      clock.mockRestore();
    }
    expect(admitted.status).toBe('created');
    expect(await redis.get(sharedAccountQuotaKey(accountEmail))).toBe(admitted.lease.sharedQuotaBucket + ',1,10');
  });

  it('does not admit the same fast request a second time after Redis loses its state', async () => {
    const accountEmail = 'fast@example.com';
    const request = {
      accountEmail, product: 'api', installationId: 'api-account', operation: 'api_generate',
      idempotencyKey: 'replayed-after-failover', payload: { model: 'text_fast' },
    };
    const reservation = {
      units: { requests: 1, tokens: 10, concurrent: 1 },
      limits: { requests: 5, tokens: 100, concurrent: 4 },
      quotaTtlSeconds: 3600, leaseTtlSeconds: 30,
      sharedAccountQuota: { mode: 'enforce', requests: 5, tokens: 100 },
    };
    const admission = { request_id: randomUUID(), state: 'DISPATCHING', created_at: new Date() };
    mockAdmissions.create.mockResolvedValueOnce({ status: 'created', admission })
      .mockResolvedValueOnce({ status: 'replayed', admission });
    mockAdmissions.claim.mockResolvedValue({ status: 'transitioned' });
    const entries = [];
    const record = vi.fn(async entry => entries.push({
      account_email: entry.accountEmail, installation_id: entry.installationId, product: entry.product,
      reservation_id: entry.reservationId, units: entry.units, lease_token: entry.leaseToken,
      shared_account_quota: entry.sharedAccountQuota, reserved_at: admission.created_at,
      quota_expires_at: new Date(+admission.created_at + 3600000), lease_expires_at: new Date(+admission.created_at + 30000),
      retain_until: new Date(+admission.created_at + 3600000),
    }));
    const disable = enableGatewayQuotaRecovery({ record, listActive: async () => entries });
    try {
      expect(await fastAdmit({ request, reservation, maxProviderMs: 10000 }))
        .toMatchObject({ status: 'created', requestId: admission.request_id });
      await redis.flushdb();
      await ensureGatewayQuotaReady({ force: true });
      expect(await fastAdmit({ request, reservation, maxProviderMs: 10000 }))
        .toMatchObject({ status: 'replayed', requestId: admission.request_id });
      expect(record).toHaveBeenCalledTimes(1);
      expect(mockAdmissions.claim).toHaveBeenCalledTimes(1);
      expect(await redis.get(sharedAccountQuotaKey(accountEmail))).toMatch(/^\d+,1,10$/);
    } finally {
      disable();
    }
  });
});
