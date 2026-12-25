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
    this.disconnect = vi.fn();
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
import IORedis from 'ioredis';

import { redisEvents, getActiveRedisUrl } from '../../src/redis/client.js';
const onFailover = redisEvents.on.mock.calls.find(([event]) => event === 'failover')[1];

describe('producer failover lifecycle', () => {
  it('tries the next reset even after a close error', async () => {
    await closeQueue();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      getActiveRedisUrl.mockReturnValue('redis://fixture-one:6379');
      const original = getQueue();
      original.close.mockRejectedValueOnce(new Error('fixture close rejected'));
      await onFailover();
      expect(original.close).toHaveBeenCalledOnce();
      expect(log).toHaveBeenCalledOnce();

      getActiveRedisUrl.mockReturnValue('redis://fixture-two:6379');
      const calls = Queue.mock.calls.length;
      await onFailover();
      expect(Queue.mock.calls.length).toBe(calls + 1);
      const options = Queue.mock.calls.at(-1)[1];
      expect(options.connection).toBeDefined();
      expect(getActiveRedisUrl).toHaveBeenLastCalledWith();
    } finally {
      await closeQueue();
      getActiveRedisUrl.mockReturnValue('redis://localhost:6379');
      log.mockRestore();
    }
  });

  it('does not restart after shutdown was requested during reset', async () => {
    const original = getQueue();
    let completeClose;
    original.close.mockImplementationOnce(() => new Promise(resolve => { completeClose = resolve; }));
    const count = Queue.mock.calls.length;
    const reset = onFailover();
    await Promise.resolve();
    const shuttingDown = closeQueue();
    completeClose();
    await Promise.all([reset, shuttingDown]);
    expect(Queue.mock.calls.length).toBe(count);
  });
});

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

  it('bounds producer retries and disconnects an unavailable retired connection', async () => {
    await closeQueue();
    getQueue();
    expect(IORedis).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      maxRetriesPerRequest: 1, enableOfflineQueue: false, commandTimeout: 5_000,
    }));
    const conn = Queue.mock.calls.at(-1)[1].connection;
    conn.quit.mockRejectedValueOnce(new Error('fixture connection unavailable'));
    await closeQueue();
    expect(conn.disconnect).toHaveBeenCalledOnce();
  });

  it('queue jobs default to 2 attempts', async () => {
    await closeQueue();
    getQueue();
    expect(QUEUE_ATTEMPTS).toBe(2);
    const opts = Queue.mock.calls.at(-1)[1];
    expect(opts.defaultJobOptions.attempts).toBe(2);
  });
});
it('queue diagnostics never expose actual endpoint or arbitrary error',async()=>{
 await closeQueue();const info=vi.spyOn(console,'info').mockImplementation(()=>{}),error=vi.spyOn(console,'error').mockImplementation(()=>{});
 try{getActiveRedisUrl.mockReturnValue('redis://PRIVATE-USER:PRIVATE-PASS@private-redis.invalid:6379');const q=getQueue();q.on.mock.calls.find(([name])=>name==='error')[1](Error('PRIVATE-REDIS-ERROR'));
 expect(JSON.stringify([...info.mock.calls,...error.mock.calls])).not.toMatch(/private/i);
 }finally{await closeQueue();getActiveRedisUrl.mockReturnValue('redis://localhost:6379');info.mockRestore();error.mockRestore();}
});
