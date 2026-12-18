import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let redis;
vi.mock('../../src/redis/client.js', () => ({ getRedis: () => redis }));
import { fastFinish, PERSIST_STREAM, REQUEST_TTL_SECONDS } from '../../src/gateway/fast/fastStore.js';

const fixture = process.env.GATEWAY_TEST_REDIS_URL;
describe.skipIf(!fixture)('fast finish status in disposable Redis', () => {
  beforeAll(async () => {
    const url = new URL(fixture);
    if (url.protocol !== 'redis:' || url.hostname !== '127.0.0.1' || !url.port) throw new Error('Use a loopback fixture');
    redis = new Redis(fixture, {
      keyPrefix: 'fast-finish-fixture:' + randomUUID() + ':',
      connectTimeout: 1000, maxRetriesPerRequest: 0, retryStrategy: () => null,
    });
    await redis.ping();
  });

  afterAll(async () => {
    if (!redis) return;
    try { await redis.del('gateway:fast:req:missing', 'gateway:fast:req:live', 'gateway:fast:req:no-ttl', PERSIST_STREAM); }
    finally { redis.disconnect(); }
  });

  it('leaves missing status absent, preserves finite TTL, and repairs a missing TTL for existing status', async () => {
    const finish = requestId => fastFinish({
      lease: { accountEmail: 'fixture@example.invalid', installationId: 'fixture', product: 'web', reservationId: 'fixture' },
      requestId, state: 'SUCCEEDED', usage: null, job: { request_id: requestId }, releaseLease: false,
    });
    const live = 'gateway:fast:req:live';
    const noTtl = 'gateway:fast:req:no-ttl';
    await redis.hset(live, 'request_id', 'live', 'meta', '{"test":true}', 'state', 'DISPATCHING');
    await redis.expire(live, 60);
    await redis.hset(noTtl, 'request_id', 'no-ttl', 'state', 'DISPATCHING');
    await finish('missing');
    await finish('live');
    await finish('no-ttl');
    expect(await redis.exists('gateway:fast:req:missing')).toBe(0);
    expect(await redis.hgetall(live)).toMatchObject({ meta: '{"test":true}', state: 'SUCCEEDED' });
    const liveTtl = await redis.ttl(live);
    expect(liveTtl).toBeGreaterThan(0);
    expect(liveTtl).toBeLessThanOrEqual(60);
    const repaired = await redis.ttl(noTtl);
    expect(repaired).toBeGreaterThan(0);
    expect(repaired).toBeLessThanOrEqual(REQUEST_TTL_SECONDS);
    expect(await redis.xlen(PERSIST_STREAM)).toBe(3);
  });
});
