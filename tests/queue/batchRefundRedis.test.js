import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import IORedis from 'ioredis';
import { settleBatchRedisQuota } from '../../src/middleware/rateLimiter.js';

it('rejects an unscoped settlement and does not touch Redis for privileged usage', async () => {
  const redis = { eval: vi.fn() };
  await expect(settleBatchRedisQuota('fixture@example.invalid', 'not-scoped', {}, { redis })).rejects.toThrow(TypeError);
  await expect(settleBatchRedisQuota('fixture@example.invalid', 'f'.repeat(64), {}, { redis })).resolves.toBe('not_charged');
  expect(redis.eval).not.toHaveBeenCalled();
});

const uri = process.env.TEST_BATCH_SETTLEMENT_REDIS_URL;
describe.skipIf(!uri)('disposable Redis batch settlements', () => {
  let redis;
  beforeAll(async () => {
    const parsed = new URL(uri);
    if (parsed.hostname !== '127.0.0.1' || !parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new Error('Use a dedicated plain loopback Redis server');
    }
    redis = new IORedis(uri, { connectTimeout: 2000, maxRetriesPerRequest: 1 });
    await redis.ping();
  });
  afterAll(async () => { await redis?.quit(); });

  it('credits matching windows once on concurrent delivery, even if the first reply was lost', async () => {
    const email = randomUUID() + '@example.invalid';
    const receipt = randomUUID().replaceAll('-', '').repeat(2);
    const minute = 'fixture-minute';
    const day = 'fixture-day';
    const expiresAt = Date.now() + 30_000;
    await redis.multi().set(`rate:${email}:min`, 5, 'PXAT', expiresAt)
      .set(`rate:${email}:min:window`, minute, 'PXAT', expiresAt)
      .set(`rate:${email}:day`, 9, 'PXAT', expiresAt)
      .set(`rate:${email}:day:window`, day, 'PXAT', expiresAt).exec();
    const lossy = { eval: async (...args) => { await redis.eval(...args); throw Error('fixture response lost'); } };
    await expect(settleBatchRedisQuota(email, receipt, { minuteWindow: minute, dailyWindow: day }, { redis: lossy })).rejects.toThrow('fixture response lost');
    const retry = () => settleBatchRedisQuota(email, receipt, { minuteWindow: minute, dailyWindow: day }, { redis });
    await expect(Promise.all([retry(), retry()])).resolves.toEqual(['credited', 'credited']);
    expect(await redis.mget(`rate:${email}:min`, `rate:${email}:day`)).toEqual(['4', '8']);
  });

  it('does not touch a rotated or missing window', async () => {
    const email = randomUUID() + '@example.invalid';
    const expiresAt = Date.now() + 30_000;
    await redis.multi().set(`rate:${email}:day`, 7, 'PXAT', expiresAt)
      .set(`rate:${email}:day:window`, 'new-day', 'PXAT', expiresAt).exec();
    const receipt = randomUUID().replaceAll('-', '').repeat(2);
    await expect(settleBatchRedisQuota(email, receipt, { minuteWindow: 'missing', dailyWindow: 'old-day' }, { redis })).resolves.toBe('window_closed');
    expect(await redis.mget(`rate:${email}:min`, `rate:${email}:day`)).toEqual([null, '7']);
  });
});
