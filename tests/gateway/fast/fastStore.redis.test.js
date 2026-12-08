import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

let redis;
vi.mock('../../../src/redis/client.js', () => ({ getRedis: () => redis }));

const { ADMIT_LUA } = await import('../../../src/gateway/fast/fastStore.js');

// Run against a dedicated local Redis 7 fixture via GATEWAY_TEST_REDIS_URL.
const testRedisUrl = process.env.GATEWAY_TEST_REDIS_URL;

function admit({ flag = '1', idem, requestId = randomUUID(), quota = 'q', requestLimit = 10, tokenLimit = 1000 } = {}) {
  return redis.eval(
    ADMIT_LUA, 6, quota, 'c', `r:${requestId}`, idem, `req:${requestId}`, 'gateway:ready:v2',
    1, 10, 1, requestLimit, tokenLimit, 2, 60, 30, randomUUID(), requestId, 'hash', Date.now(), 60, '{}', flag,
  );
}

describe.skipIf(!testRedisUrl)('ADMIT_LUA recovery guard', () => {
  beforeAll(async () => {
    const url = new URL(testRedisUrl);
    if (url.protocol !== 'redis:' || url.hostname !== '127.0.0.1' || !url.port) {
      throw new Error('Set GATEWAY_TEST_REDIS_URL to a dedicated Redis fixture on 127.0.0.1 with an explicit port');
    }
    redis = new Redis(testRedisUrl, { db: 9, connectTimeout: 1000, maxRetriesPerRequest: 0, retryStrategy: () => null });
    await redis.ping();
  });

  beforeEach(() => redis.flushdb());
  afterAll(() => redis?.disconnect());

  it('refuses without the ready key and writes nothing', async () => {
    expect(await admit({ idem: 'idem-1' })).toEqual([0, 'recovering']);
    expect(await redis.exists('q', 'c', 'idem-1')).toBe(0);
  });

  it('admits once the ready key exists, and ignores it when the flag is 0', async () => {
    expect((await admit({ idem: 'idem-1', flag: '0' }))[0]).toBe(1);
    await redis.set('gateway:ready:v2', '1');
    expect((await admit({ idem: 'idem-2', quota: 'q2' }))[0]).toBe(1);
  });

  it('still returns the stored record for a replayed idempotency key', async () => {
    const first = randomUUID();
    expect((await admit({ idem: 'idem-1', flag: '0', requestId: first }))[0]).toBe(1);

    const replay = await admit({ idem: 'idem-1', flag: '1' });
    expect(replay[0]).toBe(2);
    expect(replay[1]).toBe(first);
  });

  it('bypasses disabled caps independently while still counting use and enforcing concurrency', async () => {
    const options = { flag: '0', requestLimit: 10, tokenLimit: 1000 };
    await redis.set('q', '10,1000', 'EX', 60);
    expect(await admit({ ...options, idem: 'requests', tokenLimit: 0 })).toEqual([0, 'requests']);
    expect(await admit({ ...options, idem: 'tokens', requestLimit: 0 })).toEqual([0, 'tokens']);
    const disabled = { ...options, requestLimit: 0, tokenLimit: 0 };
    expect(await admit({ ...disabled, idem: 'first' })).toEqual([1, 'reserved']);
    expect(await admit({ ...disabled, idem: 'second' })).toEqual([1, 'reserved']);
    expect(await admit({ ...disabled, idem: 'concurrency' })).toEqual([0, 'concurrent']);
    expect(await redis.get('q')).toBe('12,1020');
  });
});
