import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => {
  const redis = { eval: vi.fn(), exists: vi.fn(), del: vi.fn(), set: vi.fn(), config: vi.fn() };
  return { eval: redis.eval, redis };
});
// One stable client: recovery tracks the client it last verified by identity.
vi.mock('../../src/redis/client.js', () => ({ getRedis: () => state.redis }));

import {
  enableGatewayQuotaRecovery,
  ensureGatewayQuotaReady,
  FINALIZE_GATEWAY_RESERVATION_LUA,
  finalizeGatewayReservation,
  isGatewayQuotaRecoveryEnabled,
  RESERVE_GATEWAY_QUOTA_LUA,
  reserveGatewayQuota,
} from '../../src/redis/gatewayReservation.js';

const input = {
  accountEmail: 'User@Example.Test',
  installationId: 'install-1',
  product: 'web',
  reservationId: 'request-1',
  limits: { requests: 10, tokens: 1000, concurrent: 2 },
  units: { requests: 1, tokens: 100, concurrent: 1 },
  quotaTtlSeconds: 86400,
  leaseTtlSeconds: 120,
};

beforeEach(() => { state.eval.mockReset(); });

describe('reserveGatewayQuota()', () => {
  it('uses one Redis script to atomically reserve all three bounded resources', async () => {
    state.eval.mockResolvedValueOnce([1, 'reserved']);

    const reservation = await reserveGatewayQuota(input);

    expect(reservation).toEqual({ allowed: true, reason: 'reserved', leaseToken: expect.any(String) });
    expect(state.eval).toHaveBeenCalledTimes(1);
    expect(state.eval).toHaveBeenCalledWith(
      RESERVE_GATEWAY_QUOTA_LUA,
      3,
      'gateway:quota:v2:user%40example.test:install-1:web',
      'gateway:leases:v2:user%40example.test:install-1:web',
      'gateway:reservation:v2:user%40example.test:install-1:web:request-1',
      1, 100, 1, 10, 1000, 2, 86400, 120, reservation.leaseToken,
    );
  });

  it('returns an atomic denial without interpreting it as a provider retry', async () => {
    state.eval.mockResolvedValueOnce([0, 'concurrent']);
    await expect(reserveGatewayQuota(input)).resolves.toEqual({ allowed: false, reason: 'concurrent' });
  });

  it('requires caller-supplied approved bounds instead of using defaults', async () => {
    await expect(reserveGatewayQuota({ ...input, limits: { ...input.limits, tokens: 0 } }))
      .rejects.toThrow('limits.tokens must be a positive integer');
    expect(state.eval).not.toHaveBeenCalled();
  });

  it('returns no dispatch permission or lease token for a replay', async () => {
    state.eval.mockResolvedValueOnce([0, 'replayed']);

    await expect(reserveGatewayQuota(input)).resolves.toEqual({ allowed: false, reason: 'replayed' });
  });

  it('propagates Redis outages before dispatch', async () => {
    state.eval.mockRejectedValueOnce(new Error('Redis unavailable'));

    await expect(reserveGatewayQuota(input)).rejects.toThrow('Redis unavailable');
  });
});

describe('finalizeGatewayReservation()', () => {
  it('releases only the concurrency lease once terminal processing completes', async () => {
    state.eval.mockResolvedValueOnce(1);
    const leaseToken = '00000000-0000-4000-8000-000000000001';

    await expect(finalizeGatewayReservation({ ...input, leaseToken })).resolves.toBe(true);
    expect(state.eval).toHaveBeenCalledWith(
      FINALIZE_GATEWAY_RESERVATION_LUA,
      2,
      'gateway:leases:v2:user%40example.test:install-1:web',
      'gateway:reservation:v2:user%40example.test:install-1:web:request-1',
      leaseToken,
    );
  });

  it('requires the token issued with the reservation', async () => {
    await expect(finalizeGatewayReservation(input)).rejects.toThrow('leaseToken is required');
    expect(state.eval).not.toHaveBeenCalled();
  });
});

describe('ensureGatewayQuotaReady()', () => {
  let disable;
  const journal = { listActive: vi.fn(async () => []) };

  beforeEach(() => {
    for (const fn of Object.values(state.redis)) fn.mockReset();
    state.redis.config.mockResolvedValue(['maxmemory-policy', 'noeviction']);
    state.redis.set.mockResolvedValue('OK');
    state.redis.del.mockResolvedValue(1);
    disable = undefined;
  });
  afterEach(() => disable?.());

  it('makes no Redis call when recovery is off', async () => {
    expect(isGatewayQuotaRecoveryEnabled()).toBe(false);
    await ensureGatewayQuotaReady({ force: true });
    for (const fn of Object.values(state.redis)) expect(fn).not.toHaveBeenCalled();
  });

  it('reports whether recovery is enabled', () => {
    disable = enableGatewayQuotaRecovery(journal);
    expect(isGatewayQuotaRecoveryEnabled()).toBe(true);
    disable();
    expect(isGatewayQuotaRecoveryEnabled()).toBe(false);
  });

  it('rebuilds a client it has not verified, then makes no Redis call while nothing changed', async () => {
    disable = enableGatewayQuotaRecovery(journal);
    await ensureGatewayQuotaReady();
    // A new client may be a returning instance with a stale ready key, so it is cleared first.
    expect(state.redis.del).toHaveBeenCalledWith('gateway:ready:v2');
    expect(state.redis.set).toHaveBeenCalledWith('gateway:ready:v2', '1', 'NX');

    for (const fn of Object.values(state.redis)) fn.mockClear();
    await ensureGatewayQuotaReady();
    for (const fn of Object.values(state.redis)) expect(fn).not.toHaveBeenCalled();
  });

  it('with force, rebuilds only when the ready key is missing', async () => {
    disable = enableGatewayQuotaRecovery(journal);
    await ensureGatewayQuotaReady();
    for (const fn of Object.values(state.redis)) fn.mockClear();

    state.redis.exists.mockResolvedValueOnce(1);
    await ensureGatewayQuotaReady({ force: true });
    expect(state.redis.exists).toHaveBeenCalledWith('gateway:ready:v2');
    expect(state.redis.set).not.toHaveBeenCalled();

    state.redis.exists.mockResolvedValueOnce(0);
    await ensureGatewayQuotaReady({ force: true });
    expect(state.redis.set).toHaveBeenCalledWith('gateway:ready:v2', '1', 'NX');
    // The key is already missing, so it is not deleted again.
    expect(state.redis.del).not.toHaveBeenCalled();
  });
});
