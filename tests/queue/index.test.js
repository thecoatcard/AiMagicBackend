import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('bullmq', () => ({
  Queue: vi.fn().mockImplementation(function() {
    this.add = vi.fn().mockResolvedValue({ id: 'job-1' });
    this.on = vi.fn();
    this.close = vi.fn().mockResolvedValue(undefined);
  }),
}));
vi.mock('ioredis', () => ({
  default: vi.fn().mockImplementation(function() {
    this.on = vi.fn();
    this.quit = vi.fn().mockResolvedValue('OK');
  }),
}));
vi.mock('../../src/config.js', () => ({
  config: { maxRetries: 3 },
}));
vi.mock('../../src/redis/client.js', () => ({
  redisEvents: { on: vi.fn(), emit: vi.fn() },
  getActiveRedisUrl: vi.fn().mockReturnValue('redis://localhost:6379'),
}));

import { getQueue, closeQueue, QUEUE_NAME, QUEUE_ATTEMPTS } from '../../src/queue/index.js';
import { Queue } from 'bullmq';

describe('queue/index', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should export correct QUEUE_NAME', () => {
    expect(QUEUE_NAME).toBe('gemini-batch');
  });

  it('getQueue() should return a queue instance', () => {
    const queue = getQueue();
    expect(queue).toBeDefined();
    expect(queue.add).toBeDefined();
  });

  it('closeQueue() should close the queue', async () => {
    const queue = getQueue();
    await closeQueue();
    expect(queue.close).toHaveBeenCalledOnce();
  });

  it('queue jobs default to 2 attempts', async () => {
    await closeQueue();
    getQueue();
    expect(QUEUE_ATTEMPTS).toBe(2);
    const opts = Queue.mock.calls.at(-1)[1];
    expect(opts.defaultJobOptions.attempts).toBe(2);
  });
});
