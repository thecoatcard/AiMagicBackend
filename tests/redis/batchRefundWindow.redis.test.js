import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ client: null }));
vi.mock('../../src/redis/client.js', () => ({ getRedis: () => fixture.client }));
vi.mock('../../src/db/users.js', () => ({
  getUser: vi.fn(), incrementUserUsage: vi.fn(), decrementUserUsage: vi.fn(),
}));

import { refundQuota } from '../../src/middleware/rateLimiter.js';

const redisUrl = process.env.TEST_BATCH_REFUND_REDIS_URL;

describe.skipIf(!redisUrl)('batch refund window in disposable Redis', () => {
  it('does not credit a later window or recreate an expired counter', async () => {
    const url = new URL(redisUrl);
    if (url.protocol !== 'redis:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password) {
      throw new Error('Use a disposable loopback Redis fixture');
    }
    const redis = new Redis(url.href, { connectTimeout: 1000, maxRetriesPerRequest: 0, retryStrategy: () => null });
    fixture.client = redis;
    const email = 'refund-fixture-' + randomUUID() + '@example.test';
    const keys = [`rate:${email}:min`, `rate:${email}:day`, `rate:${email}:min:window`, `rate:${email}:day:window`];
    const admitted = { minuteWindow: 'admitted-minute', dailyWindow: 'admitted-day' };
    try {
      await redis.eval(`
        redis.call('SET', KEYS[1], '7', 'PX', 60000)
        redis.call('SET', KEYS[2], '9', 'PX', 60000)
        redis.call('SET', KEYS[3], 'later-minute', 'PX', 60000)
        redis.call('SET', KEYS[4], 'admitted-day', 'PX', 60000)
        return 1
      `, 4, ...keys);
      await refundQuota(email, 2, admitted);
      expect(await redis.mget(keys[0], keys[1])).toEqual(['7', '7']);
      expect(await redis.pttl(keys[1])).toBeGreaterThan(0);

      await redis.unlink(keys[1]);
      await refundQuota(email, 2, admitted);
      expect(await redis.mget(keys[0], keys[1])).toEqual(['7', null]);
      expect(await redis.pttl(keys[1])).toBe(-2);
    } finally {
      await redis.unlink(...keys).catch(() => {});
      redis.disconnect();
      fixture.client = null;
    }
  });
});
