import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('ioredis', () => {
  return {
    default: vi.fn().mockImplementation(function() {
      this.on = vi.fn();
      this.quit = vi.fn().mockResolvedValue('OK');
      this.ping = vi.fn().mockResolvedValue('PONG');
    }),
  };
});

vi.mock('../../src/redis/systemConfig.js', () => ({
  loadSystemConfigFromDb: vi.fn().mockResolvedValue(true),
}));
vi.mock('../../src/redis/modelConfig.js', () => ({
  loadModelConfigFromDb: vi.fn().mockResolvedValue(true),
}));
vi.mock('../../src/redis/keyPool.js', () => ({
  syncApiKeysWithDb: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../src/config.js', () => ({
  config: { redisUrls: ['redis://localhost:6379', 'redis://localhost:6380'] },
}));

import { warmupRedis, syncAllBackups } from '../../src/redis/sync.js';
import { loadSystemConfigFromDb } from '../../src/redis/systemConfig.js';
import { loadModelConfigFromDb } from '../../src/redis/modelConfig.js';

describe('warmupRedis()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should load config from DB to temp client', async () => {
    await warmupRedis('redis://localhost:6379');
    expect(loadSystemConfigFromDb).toHaveBeenCalled();
    expect(loadModelConfigFromDb).toHaveBeenCalled();
  });

  it('should skip when url is empty', async () => {
    await warmupRedis('');
    expect(loadSystemConfigFromDb).not.toHaveBeenCalled();
  });

  it('should reject when a required warmup operation fails', async () => {
    const failure = new Error('database unavailable');
    loadSystemConfigFromDb.mockRejectedValueOnce(failure);

    await expect(warmupRedis('redis://localhost:6379')).rejects.toBe(failure);
  });
});

describe('syncAllBackups()', () => {
  it('refreshes the second target when a required operation fails on the first', async () => {
    vi.clearAllMocks();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    loadSystemConfigFromDb.mockRejectedValueOnce(new Error('fixture down'));
    try {
      await expect(syncAllBackups()).rejects.toMatchObject({
        name: 'AggregateError',
        message: 'Redis synchronization failed for 1 of 2 targets',
        errors: [expect.objectContaining({ message: 'Redis target #1 did not synchronize' })],
      });
      expect(loadSystemConfigFromDb).toHaveBeenCalledTimes(2);
      const [first, second] = loadSystemConfigFromDb.mock.calls;
      expect(first[0]).not.toBe(second[0]);
      expect(first[0].quit).toHaveBeenCalledOnce();
      expect(second[0].quit).toHaveBeenCalledOnce();
    } finally {
      log.mockRestore();
    }
  });

  beforeEach(() => { vi.clearAllMocks(); });

  it('should warm up all configured Redis instances', async () => {
    await syncAllBackups();
    // Called for each URL
    expect(loadSystemConfigFromDb).toHaveBeenCalledTimes(2);
  });
});
it('warmup diagnostics omit Redis endpoint and database failure details on both success and failure',async()=>{
 const info=vi.spyOn(console,'info').mockImplementation(()=>{}),error=vi.spyOn(console,'error').mockImplementation(()=>{});
 try{const endpoint='redis://PRIVATE-USER:PRIVATE-PASS@private-host.invalid:6379';
 await warmupRedis(endpoint);loadSystemConfigFromDb.mockRejectedValueOnce(Error('PRIVATE-DB-ERROR'));
 await expect(warmupRedis(endpoint)).rejects.toThrow('PRIVATE-DB-ERROR');
 expect(JSON.stringify([...info.mock.calls,...error.mock.calls])).not.toMatch(/private/i);
 }finally{info.mockRestore();error.mockRestore();}
});
