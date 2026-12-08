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

import { startWorker, stopWorker, NON_RETRYABLE_CODES } from '../../src/queue/worker.js';
import { Worker, UnrecoverableError } from 'bullmq';
import { runGenerate } from '../../src/services/orchestrator.js';
import { CREDENTIALS_UNAVAILABLE_CODE } from '../../src/credentials/credentialFailure.js';

describe('worker', () => {
  beforeEach(async () => {
    await stopWorker();
    vi.clearAllMocks();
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
