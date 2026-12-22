import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const credentialId = 'dcb3fcb8-6dfa-4b5e-abe0-2c9b358dba9b';
const requestId = '7eb7fae2-ad22-4106-831a-8a4945814aa2';
const request = {
  accountEmail: 'shutdown@example.test', installationId: 'synthetic', product: 'dictation',
  operation: 'dictation_cleanup', idempotencyKey: 'shutdown-fixture',
};
const reservation = {
  limits: { requests: 10, tokens: 1000, concurrent: 3 }, units: { requests: 1, tokens: 1, concurrent: 1 },
  quotaTtlSeconds: 60, leaseTtlSeconds: 60,
};

let gateway;
let deps;
let dispatch;

beforeEach(async () => {
  vi.resetModules();
  gateway = await import('../../../src/gateway/fast/executeFastRequest.js');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.spyOn(console, 'info').mockImplementation(() => {});
  dispatch = vi.fn(async () => ({ status: 'SUCCEEDED', value: 'done' }));
  deps = {
    admit: vi.fn(async () => ({ status: 'created', requestId, createdMs: Date.now(),
      payloadHash: 'synthetic', lease: { ...request, leaseToken: 'synthetic-lease' } })),
    finish: vi.fn(),
    ring: { lease: vi.fn(() => 'token'), release: vi.fn(), material: vi.fn(async () => 'synthetic') },
  };
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function execute() {
  return gateway.executeFastRequest({ request, reservation, credentialId, maxProviderMs: 5000, dispatch }, deps);
}

it('joins an already running retry without publishing the same job twice', async () => {
  let finishRetry;
  const running = new Promise(resolve => { finishRetry = resolve; });
  deps.finish.mockRejectedValueOnce(new Error('synthetic first failure')).mockReturnValueOnce(running);
  await expect(execute()).resolves.toMatchObject({ status: 'succeeded' });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(deps.finish).toHaveBeenCalledTimes(2);
  const drain = gateway.drainFastFinishes({ timeoutMs: 500, retryDelayMs: 20 });
  const settled = vi.fn();
  void drain.then(settled);
  await vi.advanceTimersByTimeAsync(100);
  expect(settled).not.toHaveBeenCalled();
  expect(deps.finish).toHaveBeenCalledTimes(2);
  expect(gateway.drainFastFinishes()).toBe(drain);
  finishRetry();
  await expect(drain).resolves.toEqual({ drained: true, outstanding: 0, backgroundTasks: 0 });
  await expect(execute()).resolves.toEqual({ status: 'unavailable' });
  expect(deps.admit).toHaveBeenCalledOnce();
  expect(deps.finish.mock.calls[1][0]).toEqual(deps.finish.mock.calls[0][0]);
  expect(vi.getTimerCount()).toBe(0);
});

it('clears the scheduled retry and backoffs through transient failures within the shutdown budget', async () => {
  deps.finish.mockRejectedValueOnce(new Error('synthetic first failure'))
    .mockRejectedValueOnce(new Error('synthetic retryable failure')).mockResolvedValueOnce(undefined);
  await execute();
  await vi.advanceTimersByTimeAsync(0);
  expect(deps.finish).toHaveBeenCalledOnce();
  const drain = gateway.drainFastFinishes({ timeoutMs: 1_000, retryDelayMs: 25 });
  await vi.advanceTimersByTimeAsync(100);
  await expect(drain).resolves.toEqual({ drained: true, outstanding: 0, backgroundTasks: 0 });
  expect(deps.finish).toHaveBeenCalledTimes(3);
  expect(vi.getTimerCount()).toBe(0);
});

it('reports failed jobs still outstanding at the deadline and does not restart the retry timer', async () => {
  deps.finish.mockRejectedValue(new Error('synthetic Redis outage'));
  await execute();
  const drain = gateway.drainFastFinishes({ timeoutMs: 100, retryDelayMs: 25 });
  await vi.advanceTimersByTimeAsync(100);
  await expect(drain).resolves.toEqual({ drained: false, outstanding: 1, backgroundTasks: 0 });
  expect(deps.finish.mock.calls.length).toBeGreaterThan(1);
  const calls = deps.finish.mock.calls.length;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(deps.finish).toHaveBeenCalledTimes(calls);
  expect(vi.getTimerCount()).toBe(0);
});

it('does not hang on a stalled write or start remaining writes after deadline', async () => {
  let finishRetry;
  const stalled = new Promise(resolve => { finishRetry = resolve; });
  deps.finish.mockRejectedValueOnce(new Error('synthetic first failure'))
    .mockRejectedValueOnce(new Error('synthetic second failure')).mockReturnValueOnce(stalled);
  await Promise.all([execute(), execute()]);
  await vi.advanceTimersByTimeAsync(0);
  expect(deps.finish).toHaveBeenCalledTimes(2);
  const drain = gateway.drainFastFinishes({ timeoutMs: 100, retryDelayMs: 25 });
  await vi.advanceTimersByTimeAsync(100);
  await expect(drain).resolves.toEqual({ drained: false, outstanding: 2, backgroundTasks: 0 });
  expect(deps.finish).toHaveBeenCalledTimes(3);
  finishRetry();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(deps.finish).toHaveBeenCalledTimes(3);
  expect(vi.getTimerCount()).toBe(0);
});
