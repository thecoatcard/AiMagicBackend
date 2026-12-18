import Redis from 'ioredis';
import { describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ redis: null, row: null, commits: [] }));
const endpoint = process.env.TEST_DAILY_ROTATION_REDIS_URL;
vi.mock('../../src/redis/client.js', () => ({ getRedis: () => fixture.redis, getActiveRedisUrl: () => process.env.TEST_DAILY_ROTATION_REDIS_URL }));
vi.mock('../../src/redis/modelHealth.js', () => ({ listAllModels: vi.fn(async () => []) }));
vi.mock('../../src/redis/keyPool.js', () => ({ getAllKeyStats: vi.fn(async () => ({})) }));
vi.mock('../../src/db/client.js', () => ({ getDb: async () => ({ collection(name) {
  if (name !== 'daily_snapshots') return { countDocuments: async () => 0 };
  return {
    findOne: async () => fixture.row,
    findOneAndUpdate: async (filter, update) => {
      fixture.row = { _id: filter._id, ...fixture.row, ...update.$setOnInsert, ...update.$set };
      return fixture.row;
    },
    updateOne: async (_filter, update) => {
      fixture.commits.push(update.$set.rotation_state);
      Object.assign(fixture.row, update.$set);
      return { acknowledged: true, matchedCount: 1 };
    },
  };
} }) }));
import { runDailyRotation } from '../../src/services/dailySnapshot.js';

describe.skipIf(!endpoint)('daily rotation atomic Redis ownership fence', () => {
  it('rotates a fixture counter but refuses cleanup when ownership expires between checks', async () => {
    const url = new URL(endpoint);
    if (url.protocol !== 'redis:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password) {
      throw new Error('Use a dedicated loopback Redis fixture');
    }
    const redis = new Redis(url.href, { connectTimeout: 1000, maxRetriesPerRequest: 0, retryStrategy: () => null });
    let displacedLock;
    fixture.redis = new Proxy(redis, { get(target, prop) {
      if (prop === 'eval') return async (script, count, ...args) => {
        if (script.includes('unlink with lease') && !displacedLock) {
          [displacedLock] = args;
          await target.set(displacedLock, 'fixture-next-owner', 'EX', 60);
        }
        return target.eval(script, count, ...args);
      };
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    try {
      await redis.set('rate:fixture@example.test:day', '8', 'EX', 120);
      await redis.set('model_health:local-fixture', 'kept until confirmed cleanup', 'EX', 120);
      await expect(runDailyRotation()).resolves.toEqual({ skipped: true, reason: 'rotation_lock_lost' });
      expect(fixture.commits).toEqual(['snapshot_saved']);
      expect(fixture.row.daily_usage).toEqual({ 'fixture@example.test': 8 });
      expect(await redis.get('rate:fixture@example.test:day')).toBeNull();
      expect(await redis.get('rate:fixture@example.test:day:rotating:' + fixture.row.date)).toBe('8');
      expect(await redis.get('model_health:local-fixture')).toBe('kept until confirmed cleanup');
      expect(await redis.get(displacedLock)).toBe('fixture-next-owner');
    } finally { redis.disconnect(); }
  });
});
