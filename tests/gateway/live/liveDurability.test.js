import { isDeepStrictEqual } from 'node:util';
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

  it('retries a later write failure with the first immutable event and confirmed mutable stages', async () => {
    const { durability, state, deps } = setup();
    const { handle } = await durability.admit(request);
    let stored;
    deps.appendGatewayUsageEvent.mockImplementation(async event => {
      if (stored) return { status: isDeepStrictEqual(stored, event) ? 'replayed' : 'conflict' };
      stored = structuredClone(event);
      state.events.push(stored);
      return { status: 'created' };
    });
    deps.finishLiveSessionRecord.mockRejectedValueOnce(new Error('temporary live session write failure'));
    const usage = { source: 'observed', inputTokens: 7 };
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-01T00:00:00.000Z'));
      const first = durability.finalize(handle, { status: 'SUCCEEDED', reason: 'client_close', usage, latencyMs: 8 });
      const copied = { ...handle };
      expect(durability.finalize(copied, { status: 'CANCELLED', reason: 'drained', usage: null })).toBe(first);
      await expect(first).rejects.toThrow('temporary live session write failure');
      expect(state.states.get(handle.requestId)).toBe('SUCCEEDED');
      expect(state.releases).toEqual({ reservation: 0, credential: 0 });
      usage.inputTokens = 999;
      vi.setSystemTime(new Date('2026-12-01T00:00:05.000Z'));
      const retry = durability.finalize(copied, { status: 'FAILED', reason: 'changed', usage });
      expect(retry).not.toBe(first);
      await expect(retry).resolves.toEqual({ status: 'SUCCEEDED', released: true });
      expect(state.events).toHaveLength(1);
      expect(deps.appendGatewayUsageEvent.mock.calls.map(([event]) => event)).toEqual([stored, stored]);
      expect(stored).toMatchObject({ status: 'SUCCEEDED', occurredAt: new Date('2026-12-01T00:00:00.000Z'),
        usage: { source: 'observed', inputTokens: 7 }, latencyMs: 8 });
      expect(deps.finishProviderAttempt).toHaveBeenCalledOnce();
      expect(deps.transitionAdmission).toHaveBeenCalledOnce();
      expect(deps.finishLiveSessionRecord).toHaveBeenLastCalledWith({
        sessionId: handle.sessionId, status: 'SUCCEEDED', reason: 'client_close',
      });
      expect(state.releases).toEqual({ reservation: 1, credential: 1 });
    } finally { vi.useRealTimers(); }
  });

  it('recovers a lost attempt acknowledgment only after an exact terminal state match', async () => {
    const { deps, state } = createFakeLiveDeps();
    const readTerminalMatch = vi.fn(async () => true);
    const durability = createLiveDurability({ ...deps, readTerminalMatch });
    const { handle } = await durability.admit(request);
    deps.finishProviderAttempt.mockRejectedValueOnce(new Error('attempt acknowledgment unavailable'))
      .mockResolvedValueOnce({ status: 'not_found_or_already_finished' });
    const outcome = { status: 'SUCCEEDED', reason: 'client_close', usage: null };
    await expect(durability.finalize(handle, outcome)).rejects.toThrow('attempt acknowledgment unavailable');
    await expect(durability.finalize(handle, outcome)).resolves.toEqual({ status: 'SUCCEEDED', released: true });
    expect(readTerminalMatch).toHaveBeenCalledExactlyOnceWith('gateway_provider_attempts', {
      request_id: handle.requestId, attempt_id: handle.attemptId, attempt_number: 1,
      credential_id: handle.credentialId, credential_lease_token: handle.credentialLease.leaseToken, state: 'SUCCEEDED',
    });
    expect(state.releases).toEqual({ reservation: 1, credential: 1 });
  });

  it('stops on a confirmed terminal usage conflict and does not release the leases', async () => {
    const { durability, state, deps } = setup();
    const { handle } = await durability.admit(request);
    deps.appendGatewayUsageEvent.mockResolvedValue({ status: 'conflict' });
    const first = durability.finalize(handle, { status: 'SUCCEEDED', reason: 'client_close', usage: null });
    await expect(first).rejects.toMatchObject({ retryable: false, message: 'Gateway usage write conflicted' });
    expect(durability.finalize({ ...handle }, { status: 'CANCELLED', reason: 'drained', usage: null })).toBe(first);
    expect(deps.appendGatewayUsageEvent).toHaveBeenCalledOnce();
    expect(deps.finishProviderAttempt).not.toHaveBeenCalled();
    expect(deps.transitionAdmission).not.toHaveBeenCalled();
    expect(state.releases).toEqual({ reservation: 0, credential: 0 });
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

  it('still releases both exact leases when setup failed before the live session row existed', async () => {
    const fake = createFakeLiveDeps();
    const readTerminalMatch = vi.fn(async () => false);
    const durability = createLiveDurability({ ...fake.deps, readTerminalMatch });
    fake.deps.createLiveSessionRecord.mockRejectedValueOnce(new Error('synthetic setup write failed'));
    fake.deps.finishLiveSessionRecord.mockResolvedValueOnce({ status: 'not_found_or_already_finished' });
    await expect(durability.admit(request)).rejects.toThrow('synthetic setup write failed');
    const [event] = fake.state.events;
    expect(event).toMatchObject({ status: 'CANCELLED', usage: null });
    expect(readTerminalMatch).toHaveBeenLastCalledWith('gateway_live_sessions', { _id: event.requestId });
    expect(fake.state.releases).toEqual({ reservation: 1, credential: 1 });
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
