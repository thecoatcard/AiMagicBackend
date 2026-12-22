import Redis from 'ioredis';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let redis;
const fixture = vi.hoisted(() => ({ model: null, receipts: new Map() }));
vi.mock('../../src/redis/client.js', () => ({
  getRedis: () => redis, redisEvents: { on() {}, off() {} },
}));
vi.mock('../../src/db/apiKeys.js', () => ({
  upsertApiKey: vi.fn(async () => {}), getApiKey: vi.fn(async () => null),
  removeApiKey: vi.fn(async () => {}), getAllApiKeys: vi.fn(async () => []),
  incrementApiKeyStats: vi.fn(async () => {}),
}));
vi.mock('../../src/db/config.js', () => ({
  savePersistentConfig: vi.fn(async () => {}),
  getPersistentConfig: vi.fn(async key => key === 'models' ? fixture.model : null),
  compareAndSetFallbackModels: vi.fn(async (revision, snapshot) => {
    if (revision !== fixture.model?.revision) return null;
    fixture.model = { ...snapshot, revision: (revision ?? 0) + 1 };
    return fixture.model;
  }),
}));
vi.mock('../../src/db/users.js', () => ({
  getUser: vi.fn(async () => ({ plan: 'free', limits: {} })),
  incrementUserUsage: vi.fn(), decrementUserUsage: vi.fn(),
}));
// This suite exercises real Redis windows, while modeling the Mongo receipt
// lifecycle independently. Actual Mongo receipt transactions are covered by
// userConcurrency.mongo.test.js with its disposable replica set.
vi.mock('../../src/db/legacyUsageReceipts.js', () => ({
  chargeLegacyUsage: vi.fn(async ({ id, email, count, window }) => {
    if (fixture.receipts.has(id)) throw new Error('Unexpected repeated fixture admission');
    fixture.receipts.set(id, { _id: id, account_email: email, count, window, state: 'charged' });
    return true;
  }),
  stageLegacyUsageRefund: vi.fn(async (id, email) => {
    const receipt = fixture.receipts.get(id);
    if (!receipt || receipt.account_email !== email || receipt.state === 'settled') return null;
    receipt.state = 'refund_pending';
    return receipt;
  }),
  finishLegacyRefund: vi.fn(async (id, outcome) => {
    const receipt = fixture.receipts.get(id);
    if (receipt?.state !== 'refund_pending') throw new Error('Unexpected fixture receipt state');
    receipt.redis_credit = outcome;
    receipt.state = 'settled';
  }),
}));
vi.mock('../../src/redis/systemConfig.js', () => ({
  getDefaultPerMin: async () => 30, getPlanDailyLimit: async () => 300,
}));
vi.mock('../../src/services/notifications.js', () => ({
  notifyAdminKeyPoolLow: vi.fn(), notifyQuotaWarning: vi.fn(),
}));

import { getKey, returnKey, addKey, cooldownKey, disableKey } from '../../src/redis/keyPool.js';
import { ACTIVE_LIST, COOLDOWN_ZSET } from '../../src/redis/keyPoolNames.js';
import { getActiveFallbackModels, getModelConfig, updateModelConfig } from '../../src/redis/modelConfig.js';
import { getBestModel, recordFailure, recordSuccess } from '../../src/redis/modelHealth.js';
import { checkUserRateLimit, refundQuota } from '../../src/middleware/rateLimiter.js';
import { PERSIST_DEAD_STREAM, PERSIST_STREAM } from '../../src/gateway/fast/fastStore.js';
import { processEntries } from '../../src/gateway/fast/persistWorker.js';

const runtime = process.env.AIMAGIC_POOL_TEST_REDIS_URL;
describe.skipIf(!runtime)('real isolated Redis model and credential pools', () => {
  beforeAll(async () => {
    const url = new URL(runtime);
    if (url.protocol !== 'redis:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/13') {
      throw new Error('Set a disposable local Redis URL with an explicit port and database 13.');
    }
    redis = new Redis(url.toString(), { lazyConnect: true, connectTimeout: 4000, maxRetriesPerRequest: 0, retryStrategy: () => null });
    await redis.connect();
    expect(await redis.ping()).toBe('PONG');
  });
  afterAll(() => redis?.disconnect());

  it('rotates distinct legacy pool entries and cannot revive a disabled key with a late cooldown', async () => {
    const one = 'fixture-' + randomUUID();
    const two = 'fixture-' + randomUUID();
    await addKey(one);
    await addKey(two);
    const selected = [await getKey(), await getKey()];
    expect(new Set(selected)).toEqual(new Set([one, two]));
    await disableKey(one, 'admin');
    const disabledUntil = await redis.zscore(COOLDOWN_ZSET, one);
    await cooldownKey(one, 10, 'late-fixture');
    await returnKey(one);
    expect(await redis.zscore(COOLDOWN_ZSET, one)).toBe(disabledUntil);
    expect(await redis.lrange(ACTIVE_LIST, 0, -1)).toEqual([two]);
  });

  it('honors disabled mappings and ranks recently working text models over unhealthy ones', async () => {
    await updateModelConfig({ fallbackModels: ['fixture-primary', 'fixture-secondary'], disabledModels: ['fixture-primary'] });
    expect(await getActiveFallbackModels()).toEqual(['fixture-secondary']);
    expect((await getModelConfig()).primary_model).toBe('fixture-secondary');
    for (let i = 0; i < 3; i++) {
      await recordFailure('fixture-primary', '503');
      await recordSuccess('fixture-secondary', 20);
    }
    expect(await getBestModel(['fixture-primary', 'fixture-secondary'])).toBe('fixture-secondary');
    const bucket = Math.floor(Date.now() / 900000);
    expect(await redis.ttl('model_health_bucket:fixture-secondary:' + bucket)).toBeGreaterThan(2600);
  });

  it('does not refund a different rate window after the original counters rotate', async () => {
    const email = randomUUID() + '@example.test';
    const request = () => ({ user: { email, role: 'user' } });
    const reply = { status: vi.fn().mockReturnThis(), send: vi.fn() };
    const original = request(), current = request();
    await checkUserRateLimit(original, reply);
    const min = 'rate:' + email + ':min', day = 'rate:' + email + ':day';
    await redis.rename(min, min + ':previous');
    await redis.rename(day, day + ':previous');
    await checkUserRateLimit(current, reply);
    expect(original.legacyQuotaWindow.usageReceiptId).toMatch(/^[a-f0-9]{64}$/);
    expect(current.legacyQuotaWindow.usageReceiptId).toMatch(/^[a-f0-9]{64}$/);
    expect(current.legacyQuotaWindow.usageReceiptId).not.toBe(original.legacyQuotaWindow.usageReceiptId);
    await refundQuota(email, 1, original.legacyQuotaWindow);
    expect(await redis.mget(min, day)).toEqual(['1', '1']);
    await refundQuota(email, 1, current.legacyQuotaWindow);
    expect(await redis.mget(min, day)).toEqual(['0', '0']);
    expect(await redis.ttl(min)).toBeGreaterThan(0);
    expect(reply.status).not.toHaveBeenCalled();
    expect(fixture.receipts.get(original.legacyQuotaWindow.usageReceiptId).state).toBe('settled');
    expect(fixture.receipts.get(current.legacyQuotaWindow.usageReceiptId).state).toBe('settled');
  });

  it('preserves a pending stream entry when a dead-letter write fails', async () => {
    const group = 'gateway-persist';
    await redis.xgroup('CREATE', PERSIST_STREAM, group, '0', 'MKSTREAM');
    const id = await redis.xadd(PERSIST_STREAM, '*', 'job', 'invalid fixture');
    await redis.xreadgroup('GROUP', group, 'fixture-reader', 'COUNT', 1, 'STREAMS', PERSIST_STREAM, '>');
    await redis.set(PERSIST_DEAD_STREAM, 'wrong Redis type');
    const log = { warn: vi.fn(), error: vi.fn() };
    await processEntries(redis, [[id, ['job', 'invalid fixture']]], { log });
    expect((await redis.xpending(PERSIST_STREAM, group))[0]).toBe(1);
    expect(log.error).not.toHaveBeenCalled();
    await redis.del(PERSIST_DEAD_STREAM);
    await processEntries(redis, [[id, ['job', 'invalid fixture']]], { log });
    expect((await redis.xpending(PERSIST_STREAM, group))[0]).toBe(0);
    expect(await redis.xlen(PERSIST_DEAD_STREAM)).toBe(1);
  });
});
