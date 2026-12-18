import { beforeEach, describe, expect, it, vi } from 'vitest';
import { executeFastRequest, flushFastFinishes } from '../../../src/gateway/fast/executeFastRequest.js';

const credentialA = 'dcb3fcb8-6dfa-4b5e-abe0-2c9b358dba9b';
const credentialB = '2a9f0f2c-9b0e-4b1e-8d5b-3f2f6f7e1a11';
const requestId = '7eb7fae2-ad22-4106-831a-8a4945814aa2';
const request = {
  accountEmail: 'user@test.com', installationId: 'inst-1', product: 'dictation', operation: 'dictation_cleanup',
  idempotencyKey: 'key-1', payload: { model: 'text_fast', input: { text: 'hi' }, tools: [] },
};
const reservation = { limits: { requests: 10, tokens: 1000, concurrent: 2 }, units: { requests: 1, tokens: 10, concurrent: 1 },
  quotaTtlSeconds: 60, leaseTtlSeconds: 60 };

let deps;
let dispatch;

function execute(extra = {}) {
  return executeFastRequest({ request, reservation, credentialId: credentialA, maxProviderMs: 5000,
    signal: new AbortController().signal, dispatch, ...extra }, deps);
}

beforeEach(() => {
  dispatch = vi.fn().mockResolvedValue({ status: 'SUCCEEDED', value: 'ok', usage: { source: 'observed', inputTokens: 3 } });
  deps = {
    admit: vi.fn().mockResolvedValue({ status: 'created', requestId, createdMs: Date.now(), payloadHash: 'h',
      lease: { ...request, leaseToken: 'lt' } }),
    finish: vi.fn().mockResolvedValue(undefined),
    ring: {
      lease: vi.fn(() => 'token'), release: vi.fn(), select: vi.fn().mockResolvedValue(credentialB),
      material: vi.fn().mockResolvedValue('secret-key'), cachedMaterial: vi.fn().mockReturnValue('secret-key'),
    },
  };
});

describe('executeFastRequest', () => {
  it.each([request, { ...request, product: 'api', operation: 'api_chat' }])('uses the leased key for $product', async sharedRequest => {
    const providerLease = { credentialId: credentialB, leaseToken: 'shared-provider', product: sharedRequest.product };
    deps.sharedPool = {
      acquire: vi.fn().mockResolvedValue(providerLease),
      read: vi.fn().mockResolvedValue('leased-key'),
      release: vi.fn().mockResolvedValue(true),
    };
    const shared = { ...reservation, sharedAccountQuota: { mode: 'enforce', requests: 600, tokens: 2_000_000 } };
    await expect(execute({ request: sharedRequest, reservation: shared })).resolves.toMatchObject({ status: 'succeeded' });
    await flushFastFinishes();
    expect(deps.ring.lease).not.toHaveBeenCalled();
    expect(deps.ring.cachedMaterial).not.toHaveBeenCalled();
    expect(deps.ring.material).not.toHaveBeenCalled();
    expect(deps.sharedPool.acquire).toHaveBeenCalledWith({ product: sharedRequest.product, credentialId: credentialA, ttlMs: 5000 });
    expect(deps.sharedPool.read).toHaveBeenCalledWith(providerLease);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ credentialId: credentialB, credentialKey: 'leased-key' }));
    expect(deps.sharedPool.release).toHaveBeenCalledExactlyOnceWith(providerLease);
  });

  it('serves a request with one admit and no database access, then queues the result', async () => {
    await expect(execute()).resolves.toMatchObject({ status: 'succeeded', requestId, value: 'ok',
      usage: { source: 'observed', input_tokens: 3 } });
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ credentialId: credentialA, credentialKey: 'secret-key' }));
    await flushFastFinishes();
    expect(deps.finish).toHaveBeenCalledOnce();
    const args = deps.finish.mock.calls[0][0];
    expect(args).toMatchObject({ requestId, state: 'SUCCEEDED', releaseLease: true });
    expect(args.job).toMatchObject({ request_id: requestId, state: 'SUCCEEDED', operation: 'dictation_cleanup' });
    expect(args.job).not.toHaveProperty('api_key_id');
    expect(args.job.attempts).toHaveLength(1);
    expect(args.job.attempts[0]).toMatchObject({ credential_id: credentialA, status: 'SUCCEEDED', attempt_number: 1 });
  });

  it('publishes a terminal failure when retry planning outlasts its remaining budget', async () => {
    dispatch.mockResolvedValueOnce({ status: 'FAILED', retryable: true, providerStatus: 503 });
    let finishPlan, providedSignal;
    const retry = vi.fn(({ retrySignal }) => {
      providedSignal = retrySignal;
      return new Promise(resolve => { finishPlan = resolve; });
    });
    await expect(execute({ retry, maxProviderMs: 230 })).resolves.toEqual({ status: 'failed', requestId });
    expect(providedSignal.aborted).toBe(true);
    const lateDispatch = vi.fn();
    finishPlan({ credentialId: credentialA, dispatch: lateDispatch });
    await flushFastFinishes();
    expect(lateDispatch).not.toHaveBeenCalled();
    expect(deps.finish.mock.calls[0][0]).toMatchObject({ state: 'FAILED', releaseLease: true });
    expect(deps.finish.mock.calls[0][0].job.attempts[0]).not.toHaveProperty('retry_planned');
  });

  it('carries the developer API key ID on the persist job', async () => {
    const apiKeyId = '0f58fea4-8b51-41ad-861b-5b4ffa62ec7d';
    await expect(execute({ request: { ...request, product: 'api', operation: 'api_chat', apiKeyId } }))
      .resolves.toMatchObject({ status: 'succeeded' });
    await flushFastFinishes();
    expect(deps.finish.mock.calls[0][0].job).toHaveProperty('api_key_id', apiKeyId);
  });

  it('the persist job carries the quota reservation', async () => {
    await execute();
    await flushFastFinishes();
    expect(deps.finish.mock.calls[0][0].job.quota).toEqual({
      units: reservation.units, quota_ttl_seconds: 60, lease_ttl_seconds: 60, lease_token: 'lt',
    });
  });

  it('reserves bounded publication capacity before admission and recovers each failed job when Redis recovers', async () => {
    const cap = 1_000;
    const first = await deps.admit();
    deps.admit.mockClear();
    let admit;
    const admitted = new Promise(resolve => { admit = resolve; });
    deps.admit.mockResolvedValue({ status: 'replayed', requestId, state: 'SUCCEEDED' });
    const replay = await execute();
    expect(replay.status).toBe('replayed');
    deps.admit.mockClear();
    deps.admit.mockReturnValue(admitted);
    deps.finish.mockRejectedValue(new Error('synthetic Redis unavailability'));
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    let recover;
    try {
      const active = Array.from({ length: cap }, () => execute());
      await expect(execute()).resolves.toEqual({ status: 'unavailable' });
      expect(deps.admit).toHaveBeenCalledTimes(cap);
      expect(dispatch).not.toHaveBeenCalled();
      admit(first);
      expect((await Promise.all(active)).every(result => result.status === 'succeeded')).toBe(true);
      await vi.waitFor(() => expect(deps.finish).toHaveBeenCalledTimes(cap));
      await expect(execute()).resolves.toEqual({ status: 'unavailable' });
      expect(dispatch).toHaveBeenCalledTimes(cap);

      const recoveringWrite = new Promise(resolve => { recover = resolve; });
      deps.finish.mockResolvedValue(undefined).mockReturnValueOnce(recoveringWrite);
      const flush = flushFastFinishes();
      await vi.waitFor(() => expect(deps.finish).toHaveBeenCalledTimes(cap + 1));
      await expect(execute()).resolves.toEqual({ status: 'unavailable' });
      expect(deps.admit).toHaveBeenCalledTimes(cap);
      recover();
      await flush;
      expect(deps.finish).toHaveBeenCalledTimes(cap * 2);
      const originalJobs = deps.finish.mock.calls.slice(0, cap).map(([args]) => args.job);
      const retriedJobs = deps.finish.mock.calls.slice(cap).map(([args]) => args.job);
      expect(retriedJobs).toEqual(originalJobs);
      await expect(execute()).resolves.toMatchObject({ status: 'succeeded' });
      await flushFastFinishes();
    } finally {
      admit(first);
      recover?.();
      deps.finish.mockResolvedValue(undefined);
      await flushFastFinishes();
      log.mockRestore();
    }
  });

  it('does not wait for the finish write before returning', async () => {
    let release;
    deps.finish.mockReturnValue(new Promise(resolve => { release = resolve; }));
    await expect(execute()).resolves.toMatchObject({ status: 'succeeded' });
    release();
    await flushFastFinishes();
  });

  it.each([
    [{ status: 'denied', reason: 'requests' }, { status: 'denied', reason: 'requests' }],
    [{ status: 'conflict', requestId }, { status: 'conflict', requestId }],
    [{ status: 'replayed', requestId, state: 'SUCCEEDED' }, { status: 'replayed', requestId, state: 'SUCCEEDED' }],
  ])('returns %j without dispatching', async (admitted, expected) => {
    deps.admit.mockResolvedValue(admitted);
    await expect(execute()).resolves.toEqual(expected);
    expect(dispatch).not.toHaveBeenCalled();
    expect(deps.finish).not.toHaveBeenCalled();
  });

  it('is unavailable when Redis fails and nothing was admitted', async () => {
    deps.admit.mockRejectedValue(new Error('redis down'));
    await expect(execute()).resolves.toEqual({ status: 'unavailable' });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('retries a known failure on the next key and records both attempts', async () => {
    dispatch.mockResolvedValueOnce({ status: 'FAILED', retryable: true, providerStatus: 429, providerErrorClass: 'RATE_LIMITED' });
    const second = vi.fn().mockResolvedValue({ status: 'SUCCEEDED', value: 'second', usage: null });
    const retry = vi.fn().mockResolvedValue({ credentialId: credentialB, dispatch: second });
    await expect(execute({ retry })).resolves.toMatchObject({ status: 'succeeded', value: 'second' });
    expect(retry).toHaveBeenCalledWith(expect.objectContaining({ providerStatus: 429, credentialId: credentialA }));
    await flushFastFinishes();
    const { job } = deps.finish.mock.calls[0][0];
    expect(job.attempts.map(item => [item.credential_id, item.status, item.retry_planned ?? false]))
      .toEqual([[credentialA, 'FAILED', true], [credentialB, 'SUCCEEDED', false]]);
  });

  it('timestamps each attempt before retry selection, even across UTC midnight', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-03T23:59:59.700Z'));
      deps.admit.mockResolvedValue({ ...await deps.admit(), createdMs: Date.now() });
      dispatch.mockImplementationOnce(async () => {
        vi.setSystemTime(new Date('2026-12-03T23:59:59.900Z'));
        return { status: 'FAILED', retryable: true };
      });
      const retry = async () => {
        vi.setSystemTime(new Date('2026-12-04T00:00:00.100Z'));
        return { credentialId: credentialB, dispatch: async () => {
          vi.setSystemTime(new Date('2026-12-04T00:00:00.300Z'));
          return { status: 'SUCCEEDED', value: 'second' };
        } };
      };
      await expect(execute({ retry })).resolves.toMatchObject({ status: 'succeeded' });
      await flushFastFinishes();
      const { job } = deps.finish.mock.calls[0][0];
      expect(job.attempts.map(({ started_at, finished_at }) => [started_at, finished_at])).toEqual([
        ['2026-12-03T23:59:59.700Z', '2026-12-03T23:59:59.900Z'],
        ['2026-12-04T00:00:00.100Z', '2026-12-04T00:00:00.300Z'],
      ]);
      expect(job.finished_at).toBe('2026-12-04T00:00:00.300Z');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an unknown outcome fenced and does not release its quota lease', async () => {
    dispatch.mockRejectedValue(new Error('socket hang up'));
    await expect(execute()).resolves.toMatchObject({ status: 'unresolved', requestId });
    await flushFastFinishes();
    expect(deps.finish.mock.calls[0][0]).toMatchObject({ state: 'UNRESOLVED', releaseLease: false });
  });

  it('returns the quota slot when an app client explicitly disconnects from a stream', async () => {
    const client = new AbortController();
    dispatch.mockImplementationOnce(async ({ signal }) => {
      client.abort();
      expect(signal.aborted).toBe(true);
      return { status: 'SUCCEEDED', value: 'late response' };
    });
    await expect(execute({ signal: client.signal, releaseConcurrencyOnDisconnect: true }))
      .resolves.toMatchObject({ status: 'unresolved', requestId });
    await flushFastFinishes();
    expect(deps.finish.mock.calls[0][0]).toMatchObject({ state: 'UNRESOLVED', releaseLease: true,
      job: { quota_released: true } });
  });

  it('keeps the unresolved API stream quota lease on provider timeout', async () => {
    dispatch.mockImplementation(({ signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    const apiRequest = { ...request, product: 'api', operation: 'api_chat' };
    const routeController = new AbortController();
    await expect(execute({ request: apiRequest, maxProviderMs: 120, signal: routeController.signal }))
      .resolves.toMatchObject({ status: 'unresolved', requestId });
    expect(routeController.signal.aborted).toBe(false);
    await flushFastFinishes();
    expect(deps.finish.mock.calls[0][0]).toMatchObject({ state: 'UNRESOLVED', releaseLease: false });
    expect(deps.finish.mock.calls[0][0].job).not.toHaveProperty('quota_released');
  });

  it('takes another free key when the picked one is leased, and cancels when none is free', async () => {
    deps.ring.lease.mockReturnValueOnce(null).mockReturnValueOnce('token-b');
    await expect(execute()).resolves.toMatchObject({ status: 'succeeded' });
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ credentialId: credentialB }));
    await flushFastFinishes();

    deps.ring.lease.mockReturnValue(null);
    dispatch.mockClear();
    await expect(execute()).resolves.toEqual({ status: 'unavailable', requestId });
    expect(dispatch).not.toHaveBeenCalled();
    await flushFastFinishes();
    expect(deps.finish.mock.calls.at(-1)[0]).toMatchObject({ state: 'CANCELLED' });
  });

  it('does not use a cooled credential if the selected key loses a fast ring lease race', async () => {
    deps.ring.lease.mockReturnValueOnce(null);
    deps.ring.select.mockResolvedValueOnce(credentialB);
    await expect(execute({ credentialExcludeIds: [credentialB] })).resolves.toMatchObject({ status: 'unavailable' });
    expect(deps.ring.select).toHaveBeenCalledWith({ product: request.product, excludeIds: [credentialA, credentialB] });
    expect(deps.ring.lease).toHaveBeenCalledOnce();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('tries another key when the credential cannot be read', async () => {
    deps.ring.material.mockResolvedValueOnce(null);
    const retry = vi.fn().mockResolvedValue({ credentialId: credentialB, dispatch });
    await expect(execute({ retry })).resolves.toMatchObject({ status: 'succeeded' });
    expect(retry).toHaveBeenCalledOnce();
  });

  it('releases every in-process key lease it took', async () => {
    await execute();
    expect(deps.ring.release).toHaveBeenCalledWith(credentialA, 'token');
  });
});
