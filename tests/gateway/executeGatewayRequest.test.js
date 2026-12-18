import { beforeEach, describe, expect, it, vi } from 'vitest';

const stores = vi.hoisted(() => ({
  ensureAdmissions: vi.fn(),
  ensureAttempts: vi.fn(),
  ensureUsage: vi.fn(),
  ensureCredentials: vi.fn(),
  create: vi.fn(),
  reserve: vi.fn(),
  claim: vi.fn(),
  stageRetry: vi.fn(),
  claimRetry: vi.fn(),
  begin: vi.fn(),
  remaining: vi.fn(),
  append: vi.fn(),
  finish: vi.fn(),
  transition: vi.fn(),
  release: vi.fn(),
  acquireCredential: vi.fn(),
  credentialRemaining: vi.fn(),
  releaseCredential: vi.fn(),
  readMaterial: vi.fn(),
  generate: vi.fn(),
}));

vi.mock('../../src/db/admissions.js', async importOriginal => ({
  ...await importOriginal(),
  createOrGetAdmission: stores.create,
  claimAdmissionReservationAndDispatch: stores.claim,
  stageGatewayRetryPlan: stores.stageRetry,
  claimGatewayRetryPlan: stores.claimRetry,
  transitionAdmission: stores.transition,
  ensureAdmissionIndexes: stores.ensureAdmissions,
}));

vi.mock('../../src/db/providerAttempts.js', async importOriginal => ({
  ...await importOriginal(),
  beginProviderAttempt: stores.begin,
  finishProviderAttempt: stores.finish,
  ensureProviderAttemptIndexes: stores.ensureAttempts,
}));

vi.mock('../../src/db/gatewayUsageEvents.js', async importOriginal => ({
  ...await importOriginal(),
  appendGatewayUsageEvent: stores.append,
  ensureGatewayUsageEventIndexes: stores.ensureUsage,
}));

vi.mock('../../src/db/retentionIndexes.js', () => ({ ensureRetentionIndexes: vi.fn(async () => {}) }));

vi.mock('../../src/redis/gatewayReservation.js', () => ({
  reserveGatewayQuota: stores.reserve,
  getGatewayReservationRemainingMs: stores.remaining,
  finalizeGatewayReservation: stores.release,
}));

vi.mock('../../src/db/credentials.js', () => ({
  ensureCredentialIndexes: stores.ensureCredentials,
  acquireGatewayCredential: stores.acquireCredential,
  getGatewayCredentialLeaseRemainingMs: stores.credentialRemaining,
  releaseGatewayCredential: stores.releaseCredential,
  getActiveCredentialMaterial: stores.readMaterial,
}));

vi.mock('../../src/services/gemini.js', () => ({ generateContent: stores.generate }));
import { createGeminiTextDispatch } from '../../src/gateway/geminiTextAdapter.js';

import { executeGatewayRequest, flushGatewayReleases } from '../../src/gateway/executeGatewayRequest.js';

const requestId = '9a2c56c8-004e-421f-9cb0-25bbe9d9ce25';
const attemptId = '0147d469-513e-4cdd-9ba4-18edff6c9073';
const credentialId = 'eb97d533-4b5d-4111-aa80-e4b72c99360c';
const leaseToken = '3ccc05d8-caf5-45a8-bbe5-19df32543b55';
const credentialLease = { credentialId, leaseToken: '65057393-9503-4982-8ee2-6116b8308f4d', product: 'web' };
const request = {
  accountEmail: 'member@example.test',
  installationId: 'install-1',
  product: 'web',
  operation: 'generate',
  idempotencyKey: 'request-1',
  payload: { prompt: 'Fixture only' },
};
const admission = {
  request_id: requestId,
  account_email: request.accountEmail,
  installation_id: request.installationId,
  product: request.product,
  operation: request.operation,
};
const attempt = { attempt_id: attemptId, request_id: requestId, attempt_number: 1, state: 'STARTED' };
const reservation = {
  limits: { requests: 10, tokens: 100, concurrent: 1 },
  units: { requests: 1, tokens: 10, concurrent: 1 },
  quotaTtlSeconds: 60,
  leaseTtlSeconds: 5,
};
const usage = { source: 'observed', inputTokens: 5, outputTokens: 2 };
const value = { text: 'Fixture response' };
const dispatch = vi.fn();

function execute(overrides = {}) {
  return executeGatewayRequest({ request, reservation, credentialId, maxProviderMs: 1000, dispatch, ...overrides });
}

beforeEach(() => {
  vi.resetAllMocks();
  stores.ensureAdmissions.mockResolvedValue();
  stores.ensureAttempts.mockResolvedValue();
  stores.ensureUsage.mockResolvedValue();
  stores.ensureCredentials.mockResolvedValue();
  stores.create.mockResolvedValue({ status: 'created', admission: { ...admission, state: 'ADMITTED' } });
  stores.reserve.mockResolvedValue({ allowed: true, reason: 'reserved', leaseToken });
  stores.claim.mockResolvedValue({ status: 'transitioned', admission: { ...admission, state: 'DISPATCHING' } });
  stores.begin.mockResolvedValue(attempt);
  stores.stageRetry.mockResolvedValue({ status: 'transitioned' });
  stores.claimRetry.mockResolvedValue({ status: 'transitioned' });
  stores.remaining.mockResolvedValue(2000);
  stores.append.mockResolvedValue({ status: 'created', eventId: `attempt-final:${attemptId}` });
  stores.finish.mockImplementation(async ({ state }) => ({ status: 'finished', attempt: { ...attempt, state } }));
  stores.transition.mockImplementation(async ({ to }) => ({ status: 'transitioned', admission: { ...admission, state: to } }));
  stores.release.mockResolvedValue(true);
  stores.acquireCredential.mockResolvedValue(credentialLease);
  stores.credentialRemaining.mockResolvedValue(1500);
  stores.releaseCredential.mockResolvedValue(true);
  dispatch.mockResolvedValue({ status: 'SUCCEEDED', value, usage });
});

describe('executeGatewayRequest()', () => {
  it('rejects invalid ledger attribution before admitting a request', async () => {
    await expect(execute({ request: { ...request, operation: 'Invalid label' } })).rejects.toThrow(TypeError);
    expect(stores.create).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('denies execution until the unique ledger indexes are ready and retries initialization', async () => {
    stores.ensureAdmissions.mockRejectedValueOnce(new Error('index initialization failed'));

    await expect(execute()).resolves.toEqual({ status: 'unavailable' });
    expect(stores.create).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();

    await expect(execute()).resolves.toMatchObject({ status: 'succeeded', requestId });
    expect(stores.ensureAdmissions).toHaveBeenCalledTimes(2);
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it('never dispatches the next attempt after losing its retry handoff fence', async () => {
    const alternate = vi.fn(async () => ({ status: 'SUCCEEDED', value, usage }));
    dispatch.mockResolvedValueOnce({ status: 'FAILED', retryable: true });
    stores.claimRetry.mockResolvedValueOnce({ status: 'not_found_or_state_changed' });
    await expect(execute({ retry: async () => ({ credentialId, dispatch: alternate }) })).resolves.toEqual({
      status: 'unresolved', requestId,
    });
    expect(dispatch).toHaveBeenCalledOnce();
    expect(alternate).not.toHaveBeenCalled();
    const staged = stores.stageRetry.mock.calls[0][0];
    expect(staged).toMatchObject({ requestId, priorAttemptId: attemptId, attemptNumber: 2 });
    expect(stores.claimRetry).toHaveBeenCalledExactlyOnceWith({ requestId, token: staged.token, attemptNumber: 2 });
  });

  it('persists admission, reservation and attempt before dispatch and releases after accounting', async () => {
    await expect(execute()).resolves.toMatchObject({ status: 'succeeded', requestId, value });

    const sequence = [
      // The first key lease is taken while the admission is reserved and claimed in one write.
      stores.create, stores.reserve, stores.acquireCredential, stores.claim,
      stores.begin, stores.remaining, stores.credentialRemaining,
      dispatch, stores.append, stores.finish, stores.transition, stores.release, stores.releaseCredential,
    ];
    const order = sequence.map(mock => {
      expect(mock).toHaveBeenCalledOnce();
      return mock.mock.invocationCallOrder[0];
    });
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(stores.reserve).toHaveBeenCalledWith(expect.objectContaining({
      accountEmail: request.accountEmail,
      installationId: request.installationId,
      product: request.product,
      reservationId: requestId,
      ...reservation,
    }));
    expect(stores.claim).toHaveBeenCalledWith({ requestId, leaseToken });
    expect(stores.remaining).toHaveBeenCalledWith(expect.objectContaining({ reservationId: requestId, leaseToken }));
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      requestId, attemptId, credentialId, credentialLease, signal: expect.any(AbortSignal),
    }));
    expect(stores.append).toHaveBeenCalledWith(expect.objectContaining({
      attemptId, requestId, credentialId, usage, status: 'SUCCEEDED',
      accountEmail: request.accountEmail, product: request.product, operation: request.operation,
    }));
    expect(stores.finish).toHaveBeenCalledWith(expect.objectContaining({ requestId, attemptNumber: 1, state: 'SUCCEEDED' }));
    expect(stores.transition).toHaveBeenCalledWith({ requestId, from: 'DISPATCHING', to: 'SUCCEEDED' });
    expect(stores.release).toHaveBeenCalledWith(expect.objectContaining({ reservationId: requestId, leaseToken }));
  });

  it('settles a deadline during credential preparation without sending or fencing the request', async () => {
    let releaseCredentialRead;
    stores.readMaterial.mockReturnValue(new Promise(resolve => { releaseCredentialRead = resolve; }));
    const adapter = createGeminiTextDispatch({ providerModel: 'fixture-text', text: 'fixture',
      maxOutputTokens: 100, maxResponseBytes: 4096, log: { warn() {} } });
    await expect(execute({ dispatch: adapter, maxProviderMs: 50 })).resolves.toEqual({ status: 'unavailable', requestId });
    expect(stores.readMaterial).toHaveBeenCalledOnce();
    expect(stores.generate).not.toHaveBeenCalled();
    expect(stores.append).toHaveBeenCalledWith(expect.objectContaining({ status: 'CANCELLED', usage: null }));
    expect(stores.transition).toHaveBeenCalledWith({ requestId, from: 'DISPATCHING', to: 'CANCELLED' });
    await flushGatewayReleases();
    expect(stores.release).toHaveBeenCalledOnce();
    expect(stores.releaseCredential).toHaveBeenCalledOnce();
    releaseCredentialRead('fixture-key');
    await new Promise(resolve => setImmediate(resolve));
    expect(stores.generate).not.toHaveBeenCalled();
  });

  it('keeps the request and its leases fenced after the actual provider dispatch times out', async () => {
    stores.readMaterial.mockResolvedValue('fixture-key');
    stores.generate.mockReturnValue(new Promise(() => {}));
    const adapter = createGeminiTextDispatch({ providerModel: 'fixture-text', text: 'fixture',
      maxOutputTokens: 100, maxResponseBytes: 4096, log: { warn() {} } });
    const retry = vi.fn();
    await expect(execute({ dispatch: adapter, maxProviderMs: 50, retry })).resolves.toEqual({ status: 'unresolved', requestId });
    expect(stores.generate).toHaveBeenCalledOnce();
    expect(stores.append).toHaveBeenCalledWith(expect.objectContaining({ status: 'UNRESOLVED' }));
    expect(retry).not.toHaveBeenCalled();
    await flushGatewayReleases();
    expect(stores.release).not.toHaveBeenCalled();
    expect(stores.releaseCredential).not.toHaveBeenCalled();
  });

  it('persists a known failure without waiting for a stuck retry planner', async () => {
    dispatch.mockResolvedValueOnce({ status: 'FAILED', retryable: true, providerStatus: 503 });
    let finishPlan, providedSignal;
    const retry = vi.fn(({ retrySignal }) => {
      providedSignal = retrySignal;
      return new Promise(resolve => { finishPlan = resolve; });
    });
    await expect(execute({ retry, maxProviderMs: 180 })).resolves.toEqual({ status: 'failed', requestId });
    expect(providedSignal.aborted).toBe(true);
    expect(stores.append).toHaveBeenCalledWith(expect.objectContaining({ status: 'FAILED' }));
    expect(stores.append.mock.calls[0][0]).not.toHaveProperty('retryPlanned');
    const lateDispatch = vi.fn();
    finishPlan({ credentialId, dispatch: lateDispatch });
    await flushGatewayReleases();
    expect(lateDispatch).not.toHaveBeenCalled();
    expect(stores.release).toHaveBeenCalledOnce();
  });

  it('gives back the early key lease when the admission cannot be claimed', async () => {
    stores.claim.mockResolvedValue({ status: 'conflict' });

    await expect(execute()).resolves.toEqual({ status: 'unavailable', requestId });
    await flushGatewayReleases();
    expect(dispatch).not.toHaveBeenCalled();
    expect(stores.releaseCredential).toHaveBeenCalledOnce();
  });

  it('does not start an attempt when the credential is leased elsewhere', async () => {
    // The picked key and the any-free-key fallback are both taken.
    stores.acquireCredential.mockResolvedValueOnce(null).mockResolvedValueOnce(null);

    await expect(execute()).resolves.toEqual({ status: 'unavailable', requestId });
    expect(stores.begin).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(stores.transition).toHaveBeenCalledWith({ requestId, from: 'DISPATCHING', to: 'CANCELLED' });
    expect(stores.release).toHaveBeenCalledOnce();
  });

  it('takes another free key when the picked key was leased by a concurrent request', async () => {
    const otherCredential = 'd21990fc-adcf-4e24-a31f-95bae36969df';
    stores.acquireCredential.mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...credentialLease, credentialId: otherCredential });

    await expect(execute()).resolves.toMatchObject({ status: 'succeeded', requestId });
    expect(stores.acquireCredential).toHaveBeenNthCalledWith(1, expect.objectContaining({ credentialId }));
    expect(stores.acquireCredential).toHaveBeenNthCalledWith(2, expect.objectContaining({ excludeIds: [credentialId] }));
    expect(stores.begin).toHaveBeenCalledWith(expect.objectContaining({ credentialId: otherCredential }));
  });

  it('keeps the model pool exclusions when acquiring an alternate durable credential', async () => {
    const cooling = '4a212684-2a2f-4fb6-a8da-56c190d80167';
    const other = 'd21990fc-adcf-4e24-a31f-95bae36969df';
    stores.acquireCredential.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...credentialLease, credentialId: other });
    await expect(execute({ credentialExcludeIds: [cooling] })).resolves.toMatchObject({ status: 'succeeded' });
    expect(stores.acquireCredential).toHaveBeenNthCalledWith(2, expect.objectContaining({ excludeIds: [cooling, credentialId] }));
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ credentialId: other }));
  });

  it('passes the provider error label to the retry callback', async () => {
    dispatch.mockResolvedValueOnce({ status: 'FAILED', retryable: true, providerStatus: 403, providerErrorClass: 'KEY_LEAKED' });
    const retry = vi.fn().mockResolvedValue(null);
    await execute({ retry });
    expect(retry).toHaveBeenCalledWith(expect.objectContaining({
      providerStatus: 403, providerErrorClass: 'KEY_LEAKED', credentialId,
    }));
  });

  it('does not wait for the lease release before returning', async () => {
    let finishRelease;
    stores.release.mockImplementationOnce(() => new Promise(resolve => { finishRelease = resolve; }));
    await expect(execute()).resolves.toMatchObject({ status: 'succeeded', requestId });
    expect(stores.release).toHaveBeenCalledOnce();
    finishRelease();
    await flushGatewayReleases();
  });

  it('cancels without a provider call when the credential lease has expired', async () => {
    stores.credentialRemaining.mockResolvedValueOnce(0);

    await expect(execute()).resolves.toEqual({ status: 'cancelled', requestId });
    expect(dispatch).not.toHaveBeenCalled();
    expect(stores.releaseCredential).toHaveBeenCalledWith(credentialLease);
  });

  it('records provided usage for a known failed attempt before releasing the lease', async () => {
    dispatch.mockResolvedValueOnce({ status: 'FAILED', usage });

    await expect(execute()).resolves.toMatchObject({ status: 'failed', requestId });
    expect(stores.append).toHaveBeenCalledWith(expect.objectContaining({ status: 'FAILED', usage }));
    expect(stores.finish).toHaveBeenCalledWith(expect.objectContaining({ state: 'FAILED' }));
    expect(stores.transition).toHaveBeenCalledWith({ requestId, from: 'DISPATCHING', to: 'FAILED' });
    expect(stores.release).toHaveBeenCalledOnce();
  });

  it('retries a confirmed provider rejection with another credential under one admission', async () => {
    const nextCredential = 'dcb3fcb8-6dfa-4b5e-abe0-2c9b358dba9b';
    const nextAttemptId = 'ff80d1f7-8c51-4536-8109-c2323899ca9d';
    const nextDispatch = vi.fn().mockResolvedValue({ status: 'SUCCEEDED', value, usage });
    const retry = vi.fn().mockResolvedValue({ credentialId: nextCredential, dispatch: nextDispatch });
    dispatch.mockResolvedValueOnce({ status: 'FAILED', usage: null, retryable: true, providerStatus: 403 });
    stores.begin.mockResolvedValueOnce(attempt).mockResolvedValueOnce({ ...attempt, attempt_id: nextAttemptId, attempt_number: 2 });
    stores.acquireCredential.mockResolvedValueOnce(credentialLease).mockResolvedValueOnce({ ...credentialLease, credentialId: nextCredential });

    await expect(execute({ retry })).resolves.toMatchObject({ status: 'succeeded', requestId });
    expect(stores.create).toHaveBeenCalledOnce();
    expect(stores.reserve).toHaveBeenCalledOnce();
    expect(stores.begin).toHaveBeenCalledTimes(2);
    expect(stores.append).toHaveBeenCalledWith(expect.objectContaining({ attemptId, credentialId, status: 'FAILED', retries: 0, retryPlanned: true }));
    expect(stores.append).toHaveBeenCalledWith(expect.objectContaining({ attemptId: nextAttemptId, credentialId: nextCredential, status: 'SUCCEEDED', retries: 1 }));
    expect(stores.transition).toHaveBeenCalledExactlyOnceWith({ requestId, from: 'DISPATCHING', to: 'SUCCEEDED' });
    expect(stores.releaseCredential).toHaveBeenCalledTimes(2);
    expect(nextDispatch).toHaveBeenCalledOnce();
  });

  it('attributes each attempt to its finish time even if retry planning crosses midnight', async () => {
    const before = new Date('2026-12-18T23:59:59.999Z');
    const after = new Date('2026-12-19T00:00:00.100Z');
    const nextCredential = 'dcb3fcb8-6dfa-4b5e-abe0-2c9b358dba9b';
    const nextAttemptId = 'ff80d1f7-8c51-4536-8109-c2323899ca9d';
    const nextDispatch = vi.fn().mockResolvedValue({ status: 'SUCCEEDED', value, usage });
    stores.begin.mockResolvedValueOnce(attempt).mockResolvedValueOnce({ ...attempt, attempt_id: nextAttemptId, attempt_number: 2 });
    stores.acquireCredential.mockResolvedValueOnce(credentialLease).mockResolvedValueOnce({ ...credentialLease, credentialId: nextCredential });
    dispatch.mockResolvedValueOnce({ status: 'FAILED', retryable: true, providerStatus: 503 });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(before);
    try {
      await expect(execute({ retry: async () => {
        vi.setSystemTime(after);
        return { credentialId: nextCredential, dispatch: nextDispatch };
      } })).resolves.toMatchObject({ status: 'succeeded', requestId });
      expect(stores.append).toHaveBeenNthCalledWith(1, expect.objectContaining({ attemptId, occurredAt: before }));
      expect(stores.append).toHaveBeenNthCalledWith(2, expect.objectContaining({ attemptId: nextAttemptId, occurredAt: after }));
    } finally { vi.useRealTimers(); }
  });

  it('never retries an unresolved provider outcome', async () => {
    const retry = vi.fn();
    dispatch.mockRejectedValueOnce(new Error('Provider may have processed the request'));
    await expect(execute({ retry })).resolves.toMatchObject({ status: 'unresolved' });
    expect(retry).not.toHaveBeenCalled();
  });

  it.each([
    ['admission insert', stores.create],
    ['quota reservation', stores.reserve],
    ['dispatch claim', stores.claim],
    ['attempt insert', stores.begin],
    ['live lease check', stores.remaining],
  ])('prevents provider dispatch when %s fails', async (_step, write) => {
    write.mockRejectedValueOnce(new Error('fixture storage failure'));

    const result = await execute();

    expect(result.status).toBe('unavailable');
    expect(dispatch).not.toHaveBeenCalled();
    expect(result).not.toHaveProperty('value');
  });

  it('does not dispatch on quota denial or issue an attempt', async () => {
    stores.reserve.mockResolvedValueOnce({ allowed: false, reason: 'requests' });

    await expect(execute()).resolves.toMatchObject({ status: 'denied', requestId });
    expect(stores.claim).not.toHaveBeenCalled();
    expect(stores.begin).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('does not dispatch when the exact lease has expired', async () => {
    stores.remaining.mockResolvedValueOnce(0);

    await expect(execute()).resolves.toMatchObject({ status: 'cancelled', requestId });
    expect(dispatch).not.toHaveBeenCalled();
    expect(stores.append).toHaveBeenCalledWith(expect.objectContaining({ status: 'CANCELLED', usage: null }));
  });

  it('stops before reservation on an idempotency conflict', async () => {
    stores.create.mockResolvedValueOnce({ status: 'conflict', admission: { ...admission, state: 'ADMITTED' } });

    await expect(execute()).resolves.toMatchObject({ status: 'conflict', requestId });
    expect(stores.reserve).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('replays a completed state without dispatch or leaking an internal lease token', async () => {
    stores.create.mockResolvedValueOnce({
      status: 'replayed', admission: { ...admission, state: 'SUCCEEDED', reservation_lease_token: leaseToken },
    });

    await expect(execute()).resolves.toEqual({ status: 'replayed', requestId, state: 'SUCCEEDED' });
    expect(stores.reserve).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('records a thrown provider call as unresolved without releasing the live lease early', async () => {
    dispatch.mockRejectedValueOnce(new Error('fixture provider outcome unknown'));

    await expect(execute()).resolves.toMatchObject({ status: 'unresolved', requestId });
    expect(stores.append).toHaveBeenCalledWith(expect.objectContaining({ status: 'UNRESOLVED', usage: null }));
    expect(stores.finish).toHaveBeenCalledWith(expect.objectContaining({ state: 'UNRESOLVED' }));
    expect(stores.transition).toHaveBeenCalledWith({ requestId, from: 'DISPATCHING', to: 'UNRESOLVED' });
    expect(stores.release).not.toHaveBeenCalled();
    expect(stores.releaseCredential).not.toHaveBeenCalled();
  });

  it('propagates a client abort and treats the provider outcome as unresolved', async () => {
    const client = new AbortController();
    dispatch.mockImplementationOnce(async ({ signal }) => {
      client.abort();
      expect(signal.aborted).toBe(true);
      // A late provider result cannot prove the outcome of an aborted call.
      return { status: 'SUCCEEDED', value, usage };
    });

    await expect(execute({ signal: client.signal })).resolves.toMatchObject({ status: 'unresolved', requestId });
    expect(stores.append).toHaveBeenCalledWith(expect.objectContaining({ status: 'UNRESOLVED', usage: null }));
    expect(stores.release).not.toHaveBeenCalled();
    expect(stores.releaseCredential).not.toHaveBeenCalled();
  });

  it('keeps counters observed before an interrupted stream without retrying or accepting late usage', async () => {
    const client = new AbortController();
    dispatch.mockImplementationOnce(async ({ observeUsage }) => {
      observeUsage({ source: 'observed', inputTokens: 7, privateFixture: 'not a usage counter' });
      client.abort();
      observeUsage({ source: 'observed', inputTokens: 99 });
      return { status: 'SUCCEEDED', value, usage };
    });
    await expect(execute({ signal: client.signal })).resolves.toMatchObject({ status: 'unresolved', requestId });
    expect(stores.append).toHaveBeenCalledWith(expect.objectContaining({
      status: 'UNRESOLVED', usage: { source: 'observed', inputTokens: 7 },
    }));
    expect(dispatch).toHaveBeenCalledOnce();
    expect(stores.release).not.toHaveBeenCalled();
  });

  it('returns the quota slot on an explicit stream disconnect while keeping the provider fenced', async () => {
    const client = new AbortController();
    dispatch.mockImplementationOnce(async ({ signal }) => {
      client.abort();
      expect(signal.aborted).toBe(true);
      return { status: 'SUCCEEDED', value, usage };
    });
    await expect(execute({ signal: client.signal, releaseConcurrencyOnDisconnect: true }))
      .resolves.toMatchObject({ status: 'unresolved', requestId });
    await flushGatewayReleases();
    expect(stores.transition).toHaveBeenCalledWith({ requestId, from: 'DISPATCHING', to: 'UNRESOLVED' });
    expect(stores.release).toHaveBeenCalledOnce();
    expect(stores.releaseCredential).not.toHaveBeenCalled();
  });

  it.each([
    ['usage write', stores.append],
    ['attempt finalization', stores.finish],
    ['admission finalization', stores.transition],
  ])('never calls the provider again after a post-dispatch %s failure', async (_step, write) => {
    write.mockRejectedValueOnce(new Error('fixture storage failure'));

    await expect(execute()).resolves.toMatchObject({ status: 'unresolved', requestId });
    expect(stores.release).not.toHaveBeenCalled();
    expect(stores.releaseCredential).not.toHaveBeenCalled();

    stores.create.mockResolvedValueOnce({ status: 'replayed', admission: { ...admission, state: 'DISPATCHING' } });
    await expect(execute()).resolves.toEqual({ status: 'replayed', requestId, state: 'DISPATCHING' });
    expect(dispatch).toHaveBeenCalledOnce();
    expect(stores.reserve).toHaveBeenCalledOnce();
  });

  it('commits the recovery event before making the attempt terminal', async () => {
    await expect(execute()).resolves.toMatchObject({ status: 'succeeded' });
    expect(stores.append.mock.invocationCallOrder[0]).toBeLessThan(stores.finish.mock.invocationCallOrder[0]);
  });

  it('does not make the attempt terminal when the recovery event write fails', async () => {
    stores.append.mockRejectedValueOnce(new Error('usage store unavailable'));
    await expect(execute()).resolves.toMatchObject({ status: 'unresolved', requestId });
    expect(stores.finish).not.toHaveBeenCalled();
    expect(stores.transition).not.toHaveBeenCalledWith(expect.objectContaining({ to: 'SUCCEEDED' }));
  });

  it('leaves a durable recovery event when attempt finalization fails', async () => {
    stores.finish.mockRejectedValueOnce(new Error('attempt store unavailable'));
    await expect(execute()).resolves.toMatchObject({ status: 'unresolved', requestId });
    expect(stores.append).toHaveBeenCalledOnce();
    expect(stores.transition).not.toHaveBeenCalledWith(expect.objectContaining({ to: 'SUCCEEDED' }));
  });
});
