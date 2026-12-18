import { describe, expect, it, vi } from 'vitest';
import { createLiveDurability } from '../../../src/gateway/live/liveDurability.js';
import { PLACEHOLDER_LIVE_LIMITS } from '../../../src/gateway/live/liveConstants.js';
import { createFakeLiveDeps } from '../../helpers/fakeLive.js';

const user = { email: 'User@Test.com', installationId: 'inst-1', product: 'web' };
const credentialId = 'dcb3fcb8-6dfa-4b5e-abe0-2c9b358dba9b';
const reservation = {
  limits: { requests: 10, tokens: 1000, concurrent: 2 }, units: { requests: 1, tokens: 1, concurrent: 1 },
  quotaTtlSeconds: 3600, leaseTtlSeconds: 3600,
};
const prepared = { reservation, credentialId, limits: PLACEHOLDER_LIVE_LIMITS, providerModel: 'chosen-live' };
const request = { user, operation: 'live_transcribe', model: 'live', tools: [], idempotencyKey: 'k1', prepared };

function setup(options) {
  const fake = createFakeLiveDeps(options);
  return { ...fake, durability: createLiveDurability(fake.deps) };
}

describe('live durability', () => {
  it('writes admission, reservation and attempt before returning a handle', async () => {
    const { durability, state } = setup();
    const result = await durability.admit(request);
    expect(result.status).toBe('admitted');
    expect(state.order).toEqual(['admission', 'reserve', 'attempt']);
    expect(state.states.get(result.handle.requestId)).toBe('DISPATCHING');
    expect(state.sessions.get(result.handle.sessionId)).toBeTruthy();
    expect(result.handle.accountEmail).toBe('user@test.com');
    expect(result.handle.providerModel).toBe('chosen-live');
  });

  it('uses the selected provider pool on the lease race and retains original product quota', async () => {
    const { durability, deps } = setup();
    const alternate = 'd21990fc-adcf-4e24-a31f-95bae36969df';
    deps.acquireGatewayCredential.mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ credentialId: alternate, product: 'shared', leaseToken: 'fixture-token' });
    const result = await durability.admit({ ...request, prepared: { ...prepared, credentialPoolProduct: 'shared' } });
    expect(result.handle.credentialLease).toMatchObject({ credentialId: alternate, product: 'shared' });
    expect(deps.acquireGatewayCredential).toHaveBeenNthCalledWith(2, expect.objectContaining({
      product: 'shared', excludeIds: [credentialId],
    }));
    expect(deps.reserveGatewayQuota).toHaveBeenCalledWith(expect.objectContaining({ product: 'web' }));
    await durability.finalize(result.handle, { status: 'SUCCEEDED', reason: 'fixture', usage: null });
    expect(deps.releaseGatewayCredential).toHaveBeenCalledWith(result.handle.credentialLease);
  });

  it('replays a repeated key without a second reservation and flags a changed payload', async () => {
    const { durability, deps } = setup();
    await durability.admit(request);
    expect((await durability.admit(request)).status).toBe('replayed');
    expect((await durability.admit({ ...request, model: 'other' })).status).toBe('conflict');
    expect(deps.reserveGatewayQuota).toHaveBeenCalledTimes(1);
  });

  it('denies and cancels when the concurrency lease is refused', async () => {
    const { durability, state, deps } = setup({ denyReserve: true });
    const result = await durability.admit(request);
    expect(result.status).toBe('denied');
    expect(state.states.get(result.requestId)).toBe('CANCELLED');
    expect(deps.beginProviderAttempt).not.toHaveBeenCalled();
  });

  it('cancels and releases the reservation when no credential is available', async () => {
    const { durability, state } = setup({ noCredential: true });
    const result = await durability.admit(request);
    expect(result.status).toBe('unavailable');
    expect(state.states.get(result.requestId)).toBe('CANCELLED');
    expect(state.releases.reservation).toBe(1);
  });

  it('refuses a lease TTL that cannot cover the session', async () => {
    const { durability, state } = setup();
    await expect(durability.admit({ ...request, prepared: { ...prepared, reservation: { ...reservation, leaseTtlSeconds: 60 } } }))
      .rejects.toThrow(/leaseTtlSeconds/);
    expect(state.order).toEqual([]);
  });

  it('releases both leases exactly once however often finalize is called', async () => {
    const { durability, state } = setup();
    const { handle } = await durability.admit(request);
    const results = await Promise.all([
      durability.finalize(handle, { status: 'SUCCEEDED', reason: 'client_close', usage: null }),
      durability.finalize(handle, { status: 'CANCELLED', reason: 'drained', usage: null }),
    ]);
    await durability.finalize(handle, { status: 'FAILED', reason: 'x', usage: null });
    expect(results[0]).toBe(results[1]);
    expect(state.events).toHaveLength(1);
    expect(state.events[0]).toMatchObject({ status: 'SUCCEEDED', attemptId: handle.attemptId, usage: null });
    expect(state.releases).toEqual({ reservation: 1, credential: 1 });
    expect(state.states.get(handle.requestId)).toBe('SUCCEEDED');
  });

  it('bounds the initial durable wait without retrying or releasing leases before acknowledgment', async () => {
    const { durability, deps, state } = setup();
    const { handle } = await durability.admit(request);
    const write = Promise.withResolvers();
    deps.appendGatewayUsageEvent.mockReturnValueOnce(write.promise);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const result = durability.finalize(handle, { status: 'SUCCEEDED', reason: 'fixture', usage: null });
      const checked = expect(result).rejects.toMatchObject({ code: 'LIVE_FINALIZE_TIMEOUT' });
      expect(durability.finalize(handle, { status: 'CANCELLED', reason: 'retry' })).toBe(result);
      await vi.advanceTimersByTimeAsync(5_000);
      await checked;
      expect(deps.appendGatewayUsageEvent).toHaveBeenCalledOnce();
      expect(state.releases).toEqual({ reservation: 0, credential: 0 });
      write.resolve({ status: 'created' });
      await vi.advanceTimersByTimeAsync(0);
      expect(state.releases).toEqual({ reservation: 1, credential: 1 });
      expect(deps.appendGatewayUsageEvent).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it('records UNRESOLVED and keeps the leases fenced until they expire', async () => {
    const { durability, state } = setup();
    const { handle } = await durability.admit(request);
    await durability.finalize(handle, { status: 'UNRESOLVED', reason: 'x', usage: null });
    expect(state.events[0].status).toBe('UNRESOLVED');
    expect(state.states.get(handle.requestId)).toBe('UNRESOLVED');
    expect(state.releases).toEqual({ reservation: 0, credential: 0 });
  });

  it('stores checkpoints apart from the final usage event', async () => {
    const { durability, state } = setup();
    const { handle } = await durability.admit(request);
    await durability.checkpoint(handle, 1, { source: 'estimated', audioInputBytes: 64 });
    expect(state.checkpoints).toHaveLength(1);
    expect(state.events).toHaveLength(0);
  });

  it('releases both reservation and credential leases when dispatch claim fails in parallel', async () => {
    const fake = createFakeLiveDeps();
    const { confirmAdmissionReservation: _c, claimAdmissionDispatch: _d, ...rest } = fake.deps;
    const durability = createLiveDurability({
      ...rest,
      claimAdmissionReservationAndDispatch: async () => ({ status: 'not_found_or_state_changed' }),
    });
    await expect(durability.admit(request)).rejects.toThrow(/state changed/);
    expect(fake.state.releases).toEqual({ reservation: 1, credential: 1 });
  });
});
