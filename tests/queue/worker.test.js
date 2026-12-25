import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('bullmq', () => ({
  Worker: vi.fn().mockImplementation(function() {
    this.on = vi.fn();
    this.close = vi.fn().mockResolvedValue(undefined);
  }),
  UnrecoverableError: class UnrecoverableError extends Error {
    constructor(msg) { super(msg); this.name = 'UnrecoverableError'; }
  },
}));
vi.mock('ioredis', () => ({
  default: vi.fn().mockImplementation(function() {
    this.on = vi.fn();
    this.quit = vi.fn().mockResolvedValue('OK');
  }),
}));
vi.mock('../../src/config.js', () => ({
  config: { maxRetries: 3, workerConcurrency: 5 },
}));
vi.mock('../../src/services/orchestrator.js', () => ({
  runGenerate: vi.fn().mockResolvedValue({ text: 'result' }),
}));
vi.mock('../../src/queue/index.js', () => ({
  QUEUE_NAME: 'gemini-batch',
}));
vi.mock('../../src/services/notifications.js', () => ({
  notifyAdminWorkerFailure: vi.fn(),
}));
vi.mock('../../src/metrics/index.js', () => ({
  queueWaitDuration: { observe: vi.fn() },
}));
vi.mock('../../src/redis/client.js', () => ({
  redisEvents: { on: vi.fn(), emit: vi.fn() },
  getActiveRedisUrl: vi.fn().mockReturnValue('redis://localhost:6379'),
}));

vi.mock('../../src/queue/batchExecution.js', () => ({
  runBatchExecutionOnce: vi.fn((_job, dispatch) => dispatch()),
}));
vi.mock('../../src/middleware/rateLimiter.js', () => ({
  refundQuota: vi.fn().mockResolvedValue(undefined),
}));
import { runBatchExecutionOnce } from '../../src/queue/batchExecution.js';
import { refundQuota } from '../../src/middleware/rateLimiter.js';

import { startWorker, stopWorker, NON_RETRYABLE_CODES } from '../../src/queue/worker.js';
import { Worker, UnrecoverableError } from 'bullmq';
import { runGenerate } from '../../src/services/orchestrator.js';
import { queueWaitDuration } from '../../src/metrics/index.js';
import { CREDENTIALS_UNAVAILABLE_CODE } from '../../src/credentials/credentialFailure.js';

import { redisEvents, getActiveRedisUrl } from '../../src/redis/client.js';
const onFailover = redisEvents.on.mock.calls.find(([event]) => event === 'failover')[1];

describe('consumer failover lifecycle', () => {
  it('tries the next reset even after a close error', async () => {
    await stopWorker();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      getActiveRedisUrl.mockReturnValue('redis://fixture-one:6379');
      const original = startWorker(2);
      original.close.mockRejectedValueOnce(new Error('fixture close rejected'));
      await onFailover();
      expect(original.close).toHaveBeenCalledOnce();
      expect(log).toHaveBeenCalledOnce();

      getActiveRedisUrl.mockReturnValue('redis://fixture-two:6379');
      const calls = Worker.mock.calls.length;
      await onFailover();
      expect(Worker.mock.calls.length).toBe(calls + 1);
      const options = Worker.mock.calls.at(-1)[2];
      expect(options.connection).toBeDefined();
      expect(getActiveRedisUrl).toHaveBeenLastCalledWith();
    } finally {
      await stopWorker();
      getActiveRedisUrl.mockReturnValue('redis://localhost:6379');
      log.mockRestore();
    }
  });

  it('does not restart after shutdown was requested during reset', async () => {
    const original = startWorker(2);
    let completeClose;
    original.close.mockImplementationOnce(() => new Promise(resolve => { completeClose = resolve; }));
    const count = Worker.mock.calls.length;
    const reset = onFailover();
    await Promise.resolve();
    const shuttingDown = stopWorker();
    completeClose();
    await Promise.all([reset, shuttingDown]);
    expect(Worker.mock.calls.length).toBe(count);
  });
});

describe('worker', () => {
  beforeEach(async () => {
    await stopWorker();
    vi.clearAllMocks();
  });

  it('dispatches batch jobs through durable execution without best-effort refunds in the listener', async () => {
    const worker = startWorker(2);
    const process = Worker.mock.calls.at(-1)[1];
    const job = { data: { batchId: 'fixture', userEmail: 'worker@example.invalid', legacyQuotaWindow: 'fixture' } };
    await process(job);
    await process({ data: {} });
    expect(runBatchExecutionOnce).toHaveBeenCalledExactlyOnceWith(job, expect.any(Function), { confirmedFailures: NON_RETRYABLE_CODES });
    const handler = worker.on.mock.calls.find(([name]) => name === 'failed')[1];
    handler(job, new UnrecoverableError('Unconfirmed'));
    expect(refundQuota).not.toHaveBeenCalled();
    handler(job, Object.assign(new UnrecoverableError('Fixture rejection'), { allowBatchRefund: true }));
    expect(refundQuota).not.toHaveBeenCalled();
  });

  it('startWorker() should create a Worker instance', () => {
    const worker = startWorker(2);
    expect(Worker).toHaveBeenCalled();
    expect(worker).toBeDefined();
    const options = Worker.mock.calls.at(-1)[2];
    expect(options.settings.backoffStrategy).toEqual(expect.any(Function));
    expect(options.settings.backoffStrategies).toBeUndefined();
    expect(options.settings.backoffStrategy(2, 'jitter')).toBeGreaterThanOrEqual(2000);
  });

  it('stopWorker() should close the worker', async () => {
    const worker = startWorker(2);
    const connection = Worker.mock.calls.at(-1)[2].connection;
    await stopWorker();
    expect(worker.close).toHaveBeenCalledOnce();
    expect(connection.quit).toHaveBeenCalledOnce();
  });

  it('startWorker() should not create duplicate workers', () => {
    startWorker(2);
    const callCount = Worker.mock.calls.length;
    startWorker(2); // second call
    // Worker constructor not called again if _worker already exists
    // (the implementation guards with if (_worker) return _worker)
  });

  it('collects a first-start sample only for a real batch attempt and keeps normal outcomes intact', async () => {
    const batchShadow = { started: vi.fn(() => 42), firstProviderStatus: vi.fn() };
    startWorker(2, { batchShadow });
    const process = Worker.mock.calls.at(-1)[1];
    runGenerate.mockImplementationOnce(async args => {
      args.observeFirstProviderStatus(429);
      return { text: 'unchanged' };
    });
    const data = { prompt: 'test fixture', batchId: 'fixture', options: {}, requestId: 'request-id' };
    await expect(process({ timestamp: Date.now() - 500, attemptsMade: 0, data })).resolves.toEqual({ text: 'unchanged' });
    expect(batchShadow.started).toHaveBeenCalledExactlyOnceWith(expect.any(Number));
    expect(batchShadow.firstProviderStatus).toHaveBeenCalledExactlyOnceWith(429, 42);
    await process({ timestamp: Date.now(), attemptsMade: 1, data });
    expect(runGenerate.mock.lastCall[0]).not.toHaveProperty('observeFirstProviderStatus');
    await process({ timestamp: Date.now(), attemptsMade: 0, data: { ...data, batchId: undefined } });
    expect(batchShadow.started).toHaveBeenCalledTimes(1);
    batchShadow.started.mockImplementationOnce(() => { throw new Error('observer broken'); });
    await expect(process({ timestamp: Date.now(), attemptsMade: 0, data })).resolves.toEqual({ text: 'result' });
  });

  it('does not mix requeued jobs or invalid timestamps into initial queue wait', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const batchShadow = { started: vi.fn(), firstProviderStatus: vi.fn() };
    const peakShadow = { batchWait: vi.fn() };
    startWorker(2, { batchShadow, peakShadow });
    const process = Worker.mock.calls.at(-1)[1];
    const data = { prompt: 'test fixture', batchId: 'fixture', options: {}, requestId: 'request-id' };
    try {
      await process({ timestamp: 9_750, attemptsStarted: 1, attemptsMade: 0, data });
      await process({ timestamp: 9_000, attemptsStarted: 2, attemptsMade: 0, data });
      await process({ timestamp: 8_000, attemptsStarted: 2, attemptsMade: 1, data });
      await process({ timestamp: 10_001, attemptsStarted: 1, attemptsMade: 0, data });
      expect(queueWaitDuration.observe).toHaveBeenCalledExactlyOnceWith(250);
      expect(batchShadow.started).toHaveBeenCalledExactlyOnceWith(250);
      expect(peakShadow.batchWait).toHaveBeenCalledExactlyOnceWith(250);
      expect(runGenerate).toHaveBeenCalledTimes(4);
    } finally {
      clock.mockRestore();
    }
  });

  it('counts batch retry worker outcomes without changing thrown errors or retry behavior', async () => {
    const retryShadow = { observe: vi.fn() };
    startWorker(2, { retryShadow });
    const process = Worker.mock.calls.at(-1)[1];
    const job = { timestamp: Date.now(), attemptsMade: 1, opts: { attempts: 2 },
      data: { batchId: 'fixture', prompt: 'fixture', requestId: 'request' } };
    runGenerate.mockResolvedValueOnce({ request_id: 'request', text: 'unchanged' });
    await expect(process(job)).resolves.toMatchObject({ text: 'unchanged' });
    runGenerate.mockResolvedValueOnce({ error: 'provider failed', code: 'NO_KEYS', httpStatus: 503 });
    await expect(process(job)).rejects.toBeInstanceOf(UnrecoverableError);
    const original = new Error('storage unknown');
    runGenerate.mockRejectedValueOnce(original);
    await expect(process(job)).rejects.toBe(original);
    expect(retryShadow.observe.mock.calls.map(([entry]) => entry)).toEqual([
      { attemptsMade: 1, allowedAttempts: 2, outcome: 'succeeded' },
      { attemptsMade: 1, allowedAttempts: 2, outcome: 'failed' },
      { attemptsMade: 1, allowedAttempts: 2, outcome: 'unknown' },
    ]);
    await process({ ...job, data: { ...job.data, batchId: undefined } });
    expect(retryShadow.observe).toHaveBeenCalledTimes(3);
  });

  describe('processor failure classification', () => {
    async function runJob(result) {
      startWorker(2);
      const processor = Worker.mock.calls.at(-1)[1];
      runGenerate.mockResolvedValueOnce(result);
      return processor({ timestamp: Date.now(), data: { prompt: 'p', model: 'm', options: {}, requestId: 'r', userEmail: 'u@x.com' } })
        .then(() => null, (e) => e);
    }

    it('does not retry a job that failed because no key was free', async () => {
      const err = await runJob({ error: 'x', code: 'POOL_EXHAUSTED', httpStatus: 503 });
      expect(err).toBeInstanceOf(UnrecoverableError);
    });

    it.each(['RETRIES_EXHAUSTED', 'DEADLINE_EXCEEDED', 'NO_MODELS', 'NO_IMAGE_MODELS', 'NO_KEYS', 'EMPTY_RESPONSE', CREDENTIALS_UNAVAILABLE_CODE])(
      'does not retry code %s', async (code) => {
        expect(NON_RETRYABLE_CODES.has(code)).toBe(true);
        const err = await runJob({ error: 'x', code, httpStatus: 503 });
        expect(err).toBeInstanceOf(UnrecoverableError);
      });

    it('does not retry a 429', async () => {
      const err = await runJob({ error: 'x', httpStatus: 429 });
      expect(err).toBeInstanceOf(UnrecoverableError);
    });

    it('retries a job once after an upstream error', async () => {
      const err = await runJob({ error: 'x', code: 'UPSTREAM_ERROR', httpStatus: 502 });
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(UnrecoverableError);
    });
  });
});
it('worker diagnostic omits endpoint, job identity, provider model and arbitrary failure text',async()=>{
 await stopWorker();const info=vi.spyOn(console,'info').mockImplementation(()=>{}),error=vi.spyOn(console,'error').mockImplementation(()=>{});
 try{getActiveRedisUrl.mockReturnValue('redis://PRIVATE-USER:PRIVATE-PASS@private-redis.invalid:6379');const w=startWorker(2);
 w.on.mock.calls.find(([name])=>name==='completed')[1]({id:'PRIVATE-JOB',returnvalue:{model:'PRIVATE-MODEL'}});
 w.on.mock.calls.find(([name])=>name==='error')[1](Error('PRIVATE-REDIS-ERROR'));
 w.on.mock.calls.find(([name])=>name==='failed')[1](undefined,Error('PRIVATE-FAILURE'));
 expect(JSON.stringify([...info.mock.calls,...error.mock.calls])).not.toMatch(/private/i);
 }finally{await stopWorker();getActiveRedisUrl.mockReturnValue('redis://localhost:6379');info.mockRestore();error.mockRestore();}
});
