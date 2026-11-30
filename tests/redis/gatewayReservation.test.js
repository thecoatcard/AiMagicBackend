import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ eval: vi.fn() }));
vi.mock('../../src/redis/client.js', () => ({ getRedis: () => ({ eval: state.eval }) }));

import {
  FINALIZE_GATEWAY_RESERVATION_LUA,
  finalizeGatewayReservation,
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
