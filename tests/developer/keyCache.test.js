import { EventEmitter, once } from 'node:events';
import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/redis/client.js', () => ({ getRedis: vi.fn() }));
vi.mock('../../src/db/developerApiKeys.js', () => ({ findDeveloperKeyByHash: vi.fn() }));
vi.mock('../../src/db/users.js', () => ({ getUser: vi.fn() }));

import { createKeyCache } from '../../src/developer/keyCache.js';
import { canUseDeveloperApi } from '../../src/developer/access.js';
import { findDeveloperKeyByHash } from '../../src/db/developerApiKeys.js';
import { getUser } from '../../src/db/users.js';

const CHANNEL = 'developer:keys:invalidate';
const EPOCH = 'developer:keys:epoch';
const REVISION = 'developer:keys:revision';
const EMAIL = 'beta@example.test';
const expiry = new Date('2028-06-01T00:00:00.000Z');
const user = { plan: 'premium', role: 'user', status: 'active', developer_api_access: true, premium_expires_at: expiry };
const record = { key_id: 'id', account_email: EMAIL, scopes: ['chat'], revoked_at: null };

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function fakeRedis() {
  const values = new Map();
  const subscriptions = new Set();
  const publish = (channel, message) => {
    for (const subscriber of subscriptions) subscriber.emit('message', channel, message);
  };
  return {
    values,
    mget: vi.fn(async (...keys) => keys.map(key => values.get(key) ?? null)),
    eval: vi.fn(async (script, count, ...parameters) => {
      const keys = parameters.slice(0, count);
      const args = parameters.slice(count);
      switch (script.trim().split('\n')[0]) {
        case '-- developer key cache: reset':
          values.set(keys[0], args[0]);
          values.set(keys[1], args[0]);
          publish(args[1], args[2]);
          return 1;
        case '-- developer key cache: fill': {
          if (values.get(keys[0]) !== args[0] || (values.get(keys[1]) ?? '') !== args[1]) return 0;
          const hashes = values.get(keys[3]) ?? new Set();
          hashes.add(args[3]);
          values.set(keys[3], hashes);
          values.set(keys[2], args[2]);
          return 1;
        }
        case '-- developer key cache: invalidate':
          if (args[3]) {
            for (const hash of values.get(keys[1]) ?? []) values.delete(args[3] + hash);
          }
          values.delete(keys[1]);
          values.set(keys[0], args[0]);
          publish(args[1], args[2]);
          return 1;
        default:
          throw new Error('Unexpected test script');
      }
    }),
    duplicate: vi.fn(() => {
      const subscriber = new EventEmitter();
      subscriber.status = 'connecting';
      subscriber.subscribe = vi.fn(async () => { subscriptions.add(subscriber); });
      subscriber.disconnect = vi.fn(() => { subscriptions.delete(subscriber); });
      queueMicrotask(() => {
        subscriber.status = 'ready';
        subscriber.emit('ready');
      });
      return subscriber;
    }),
  };
}

const tick = () => new Promise(resolve => setImmediate(resolve));
const active = [];
function start(cache) {
  const lifecycle = cache.startKeyInvalidationSubscriber();
  active.push(lifecycle.stop);
}

beforeEach(() => {
  vi.resetAllMocks();
  findDeveloperKeyByHash.mockResolvedValue(record);
  getUser.mockResolvedValue(user);
});
afterEach(() => {
  for (const stop of active.splice(0)) stop();
  vi.useRealTimers();
});

describe('developer key cache', () => {
  it('preserves the distinction between a malformed expiry and indefinite premium', async () => {
    const cache = createKeyCache();
    getUser.mockResolvedValueOnce({ ...user, premium_expires_at: 'invalid' });
    getUser.mockResolvedValueOnce({ ...user, premium_expires_at: 'invalid', role: 'owner' });
    getUser.mockResolvedValueOnce({ ...user, premium_expires_at: null });

    const { account: malformed } = await cache.lookupKey('malformed');
    const { account: staff } = await cache.lookupKey('staff');
    const { account: indefinite } = await cache.lookupKey('indefinite');

    expect(canUseDeveloperApi(malformed, { publicAccess: false })).toEqual({ allowed: false, code: 'premium_required' });
    expect(canUseDeveloperApi(staff, { publicAccess: false })).toEqual({ allowed: true });
    expect(canUseDeveloperApi(indefinite, { publicAccess: false })).toEqual({ allowed: true });
  });

  it('does not reuse a cached positive key grant for a replacement account', async () => {
    const redis = fakeRedis();
    const cache = createKeyCache({ getRedis: () => redis, requireFreshPositive: true });
    start(cache);
    await tick();
    findDeveloperKeyByHash.mockResolvedValue({ ...record, account_id: 'fixture-owner-generation' });
    getUser.mockResolvedValue({ ...user, _id: 'fixture-owner-generation' });
    expect(await cache.lookupKey('old-account-fixture')).toMatchObject({ revoked: false });
    getUser.mockResolvedValue({ ...user, _id: 'fixture-replacement', has_retirement: true });
    await expect(cache.lookupKey('old-account-fixture')).resolves.toBeNull();
  });

  it('serves from memory within 30 seconds', async () => {
    const redis = fakeRedis();
    let time = 0;
    const cache = createKeyCache({ getRedis: () => redis, now: () => time });
    start(cache);
    await tick();

    const first = await cache.lookupKey('hash');
    expect(first).toEqual({
      keyId: 'id', accountEmail: EMAIL, scopes: ['chat'], revoked: false,
      account: {
        plan: 'premium', role: 'user', status: 'active', developerApiAccess: true, premiumExpiresAt: expiry.toISOString(),
      },
    });
    time = 29_999;
    expect(await cache.lookupKey('hash')).toEqual(first);
    expect(redis.mget).toHaveBeenCalledTimes(1);
    expect(getUser).toHaveBeenCalledExactlyOnceWith(EMAIL, { authOnly: true });
    time = 30_000;
    expect(await cache.lookupKey('hash')).toEqual(first);
    expect(redis.mget).toHaveBeenCalledTimes(2);
  });

  it('requires a fresh key record before a locally cached positive grant can be used', async () => {
    const redis = fakeRedis();
    const cache = createKeyCache({ getRedis: () => redis, requireFreshPositive: true });
    start(cache);
    await tick();
    expect(await cache.lookupKey('fixture-key')).toMatchObject({ revoked: false });
    findDeveloperKeyByHash.mockResolvedValueOnce({ ...record, revoked_at: new Date('2026-12-18T00:00:00Z') });
    expect(await cache.lookupKey('fixture-key')).toMatchObject({ revoked: true });
    findDeveloperKeyByHash.mockRejectedValueOnce(new Error('fixture backing store unavailable'));
    await expect(cache.lookupKey('fixture-key')).rejects.toThrow('fixture backing store unavailable');
  });

  it('falls back to Redis, then MongoDB', async () => {
    const redis = fakeRedis();
    const writer = createKeyCache({ getRedis: () => redis });
    const reader = createKeyCache({ getRedis: () => redis });
    start(writer);
    start(reader);
    await tick();

    const fromMongo = await writer.lookupKey('hash');
    expect(findDeveloperKeyByHash).toHaveBeenCalledExactlyOnceWith('hash');
    expect(await reader.lookupKey('hash')).toEqual(fromMongo);
    expect(findDeveloperKeyByHash).toHaveBeenCalledTimes(1);
    expect(await reader.lookupKey('other-hash')).toEqual(fromMongo);
    expect(findDeveloperKeyByHash).toHaveBeenCalledTimes(2);
  });

  it('keeps a MongoDB miss in memory for 30 seconds only', async () => {
    const redis = fakeRedis();
    findDeveloperKeyByHash.mockResolvedValue(null);
    let time = 0;
    const cache = createKeyCache({ getRedis: () => redis, now: () => time });
    start(cache);
    await tick();

    expect(await cache.lookupKey('missing')).toBeNull();
    time = 29_999;
    expect(await cache.lookupKey('missing')).toBeNull();
    expect(findDeveloperKeyByHash).toHaveBeenCalledTimes(1);
    expect(redis.values.has('developer:key:missing')).toBe(false);
    time = 30_000;
    expect(await cache.lookupKey('missing')).toBeNull();
    expect(findDeveloperKeyByHash).toHaveBeenCalledTimes(2);
    expect(getUser).not.toHaveBeenCalled();
  });

  it('a revoked key is refused on another instance within one second', async () => {
    const redis = fakeRedis();
    const writer = createKeyCache({ getRedis: () => redis });
    const reader = createKeyCache({ getRedis: () => redis });
    start(writer);
    start(reader);
    await tick();

    expect((await reader.lookupKey('hash')).revoked).toBe(false);
    findDeveloperKeyByHash.mockResolvedValue({ ...record, revoked_at: expiry });
    await writer.invalidateKey('hash');
    expect((await reader.lookupKey('hash')).revoked).toBe(true);
  }, 1000);

  it('account invalidation drops every key of that account', async () => {
    const redis = fakeRedis();
    const writer = createKeyCache({ getRedis: () => redis });
    const reader = createKeyCache({ getRedis: () => redis });
    start(writer);
    start(reader);
    await tick();
    findDeveloperKeyByHash.mockImplementation(async hash => hash === 'unrelated'
      ? { ...record, account_email: 'elsewhere@example.test' }
      : record);

    for (const hash of ['first', 'second', 'unrelated']) await reader.lookupKey(hash);
    getUser.mockResolvedValue({ ...user, status: 'blocked' });
    await writer.invalidateAccount(EMAIL.toUpperCase());

    expect(redis.values.has('developer:key:first')).toBe(false);
    expect(redis.values.has('developer:key:second')).toBe(false);
    expect(redis.values.has('developer:account:' + EMAIL)).toBe(false);
    expect((await reader.lookupKey('first')).account.status).toBe('blocked');
    expect((await reader.lookupKey('second')).account.status).toBe('blocked');
    expect((await reader.lookupKey('unrelated')).account.status).toBe('active');
  });

  it('rejects an old Redis entry after account invalidation even if its account set was evicted', async () => {
    const redis = fakeRedis();
    const cache = createKeyCache({ getRedis: () => redis });
    start(cache);
    await tick();

    expect((await cache.lookupKey('hash')).account.status).toBe('active');
    redis.values.delete('developer:account:' + EMAIL);
    getUser.mockResolvedValue({ ...user, status: 'blocked' });
    await cache.invalidateAccount(EMAIL);

    expect(redis.values.has('developer:key:hash')).toBe(true);
    expect((await cache.lookupKey('hash')).account.status).toBe('blocked');
  });

  it('invalidates both Redis endpoints when the writer has failed over ahead of the reader', async () => {
    const primary = fakeRedis();
    const backup = fakeRedis();
    const createStandbyRedis = vi.fn(() => ({ ...primary, disconnect: vi.fn() }));
    const writer = createKeyCache({
      getRedis: () => backup,
      getStandbyRedisUrls: () => ['primary', 'primary'],
      createStandbyRedis,
    });
    const reader = createKeyCache({ getRedis: () => primary });
    start(writer);
    start(reader);
    await tick();

    expect((await reader.lookupKey('old-key')).revoked).toBe(false);
    expect((await writer.lookupKey('old-key')).revoked).toBe(false);
    findDeveloperKeyByHash.mockResolvedValue({ ...record, revoked_at: expiry });
    await writer.invalidateKey('old-key');

    expect(createStandbyRedis).toHaveBeenCalledExactlyOnceWith('primary');
    expect(createStandbyRedis.mock.results[0].value.disconnect).toHaveBeenCalledOnce();
    expect(primary.values.has('developer:key:old-key')).toBe(false);
    expect(backup.values.has('developer:key:old-key')).toBe(false);
    expect((await reader.lookupKey('old-key')).revoked).toBe(true);
  });

  it('bounds a stalled standby operation without delaying publication to the healthy endpoint', async () => {
    const primary = fakeRedis();
    const stalled = { eval: vi.fn(() => new Promise(() => {})), disconnect: vi.fn() };
    const writer = createKeyCache({
      getRedis: () => primary,
      getStandbyRedisUrls: () => ['standby'],
      createStandbyRedis: () => stalled,
    });
    const reader = createKeyCache({ getRedis: () => primary });
    start(reader);
    await tick();
    expect((await reader.lookupKey('hash')).revoked).toBe(false);

    vi.useFakeTimers();
    findDeveloperKeyByHash.mockResolvedValue({ ...record, revoked_at: expiry });
    const failure = expect(writer.invalidateKey('hash')).rejects.toThrow(/^Developer key cache invalidation failed$/);
    expect((await reader.lookupKey('hash')).revoked).toBe(true);
    expect(stalled.disconnect).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(750);
    await failure;
    expect(stalled.disconnect).toHaveBeenCalledOnce();
  });

  it('subscriber connection has auto-pipelining off', async () => {
    const redis = fakeRedis();
    start(createKeyCache({ getRedis: () => redis }));
    await tick();
    expect(redis.duplicate).toHaveBeenCalledExactlyOnceWith({ enableAutoPipelining: false });
    expect(redis.duplicate.mock.results[0].value.subscribe).toHaveBeenCalledExactlyOnceWith(CHANNEL);
  });

  it.each(['key', 'account'])('discards a Mongo fill that raced with %s invalidation', async mutation => {
    const redis = fakeRedis();
    const writer = createKeyCache({ getRedis: () => redis });
    const reader = createKeyCache({ getRedis: () => redis });
    const observer = createKeyCache({ getRedis: () => redis });
    start(writer);
    start(reader);
    start(observer);
    await tick();

    const read = deferred();
    const stale = deferred();
    getUser.mockImplementationOnce(() => {
      read.resolve();
      return stale.promise;
    });
    const lookup = reader.lookupKey('hash');
    await read.promise;
    if (mutation === 'key') {
      findDeveloperKeyByHash.mockResolvedValue({ ...record, revoked_at: expiry });
      await writer.invalidateKey('hash');
    } else {
      getUser.mockResolvedValue({ ...user, developer_api_access: false });
      await writer.invalidateAccount(EMAIL);
    }
    stale.resolve(user);

    const isRefused = value => mutation === 'key' ? value.revoked : !value.account.developerApiAccess;
    expect(isRefused(await lookup)).toBe(true);
    expect(isRefused(await reader.lookupKey('hash'))).toBe(true);
    expect(isRefused(await observer.lookupKey('hash'))).toBe(true);
  });

  it('rejects a stale fill in Redis even before the process receives the invalidation message', async () => {
    const redis = fakeRedis();
    const reader = createKeyCache({ getRedis: () => redis });
    const observer = createKeyCache({ getRedis: () => redis });
    start(reader);
    start(observer);
    await tick();

    const read = deferred();
    const stale = deferred();
    getUser.mockImplementationOnce(() => {
      read.resolve();
      return stale.promise;
    });
    const lookup = reader.lookupKey('hash');
    await read.promise;
    const subscriber = redis.duplicate.mock.results[0].value;
    subscriber.removeAllListeners('message');
    getUser.mockResolvedValue({ ...user, status: 'blocked' });
    await observer.invalidateAccount(EMAIL);
    stale.resolve(user);

    expect((await lookup).account.status).toBe('blocked');
    expect((await observer.lookupKey('hash')).account.status).toBe('blocked');
  });

  it('bypasses both cache tiers after subscriber loss and flushes Redis on recovery', async () => {
    const redis = fakeRedis();
    const cache = createKeyCache({ getRedis: () => redis });
    start(cache);
    await tick();
    expect((await cache.lookupKey('hash')).account.status).toBe('active');
    const redisReads = redis.mget.mock.calls.length;
    const subscriber = redis.duplicate.mock.results[0].value;

    vi.useFakeTimers();
    subscriber.emit('close');
    getUser.mockResolvedValue({ ...user, status: 'blocked' });
    expect((await cache.lookupKey('hash')).account.status).toBe('blocked');
    expect(redis.mget).toHaveBeenCalledTimes(redisReads);

    await vi.advanceTimersByTimeAsync(1000);
    expect((await cache.lookupKey('hash')).account.status).toBe('blocked');
    expect(redis.mget).toHaveBeenCalledTimes(redisReads + 1);
  });

  it('drops old memory and Redis state on failover and removes the listener on stop', async () => {
    const initial = fakeRedis();
    const backup = fakeRedis();
    let redis = initial;
    const redisEvents = new EventEmitter();
    const cache = createKeyCache({ getRedis: () => redis, redisEvents });
    start(cache);
    await tick();
    await cache.lookupKey('hash');
    for (const key of [EPOCH, REVISION, 'developer:key:hash']) backup.values.set(key, initial.values.get(key));
    redis = backup;
    getUser.mockResolvedValue({ ...user, status: 'blocked' });
    redisEvents.emit('failover');

    expect(initial.duplicate.mock.results[0].value.disconnect).toHaveBeenCalledOnce();
    expect((await cache.lookupKey('hash')).account.status).toBe('blocked');
    await tick();
    expect(backup.duplicate).toHaveBeenCalledOnce();
    expect((await cache.lookupKey('hash')).account.status).toBe('blocked');
    active.pop()();
    expect(redisEvents.listenerCount('failover')).toBe(0);
    expect(backup.duplicate.mock.results[0].value.disconnect).toHaveBeenCalledOnce();
  });

  it('falls back on Redis read errors and surfaces only a sanitized invalidation error', async () => {
    const redis = fakeRedis();
    const cache = createKeyCache({ getRedis: () => redis });
    start(cache);
    await tick();
    redis.mget.mockRejectedValueOnce(new Error('Redis command data and hash'));
    expect((await cache.lookupKey('hash')).keyId).toBe('id');
    redis.eval.mockRejectedValueOnce(new Error('Redis command data and hash'));
    await expect(cache.invalidateKey('hash')).rejects.toThrow(/^Developer key cache invalidation failed$/);
  });
});

const primaryFixture = process.env.GATEWAY_TEST_REDIS_URL;
const backupFixture = process.env.GATEWAY_TEST_FAILOVER_REDIS_URL;

function assertLocalFixture(fixture) {
  const url = new URL(fixture);
  expect(url.protocol).toBe('redis:');
  expect(url.hostname).toBe('127.0.0.1');
  expect(url.port).toBeTruthy();
  expect(Boolean(url.username || url.password)).toBe(false);
}

it.skipIf(!primaryFixture)('runs the key cache scripts and cross-instance invalidation on real Redis', async () => {
  assertLocalFixture(primaryFixture);
  const redis = new Redis(primaryFixture, { enableAutoPipelining: true, lazyConnect: true });
  const id = randomUUID();
  const hash = 'hash-' + id;
  const accountEmail = id + '@example.test';
  findDeveloperKeyByHash.mockResolvedValue({ ...record, account_email: accountEmail });
  let probe;
  try {
    await redis.connect();
    const reader = createKeyCache({ getRedis: () => redis });
    const writer = createKeyCache({ getRedis: () => redis });
    start(reader);
    start(writer);
    probe = redis.duplicate({ enableAutoPipelining: false, lazyConnect: true });
    await probe.subscribe(CHANNEL);
    await vi.waitFor(async () => {
      await reader.lookupKey(hash);
      expect(await redis.exists('developer:key:' + hash)).toBe(1);
    });
    expect(await redis.smembers('developer:account:' + accountEmail)).toEqual([hash]);
    expect(await redis.ttl('developer:key:' + hash)).toBeGreaterThanOrEqual(299);

    findDeveloperKeyByHash.mockResolvedValue({ ...record, account_email: accountEmail, revoked_at: expiry });
    const message = once(probe, 'message');
    await writer.invalidateKey(hash);
    expect(await message).toEqual([CHANNEL, JSON.stringify({ hash })]);
    await vi.waitFor(async () => expect((await reader.lookupKey(hash)).revoked).toBe(true), { timeout: 1000 });

    getUser.mockResolvedValue({ ...user, status: 'blocked' });
    await writer.invalidateAccount(accountEmail);
    expect(await redis.exists('developer:key:' + hash)).toBe(0);
    expect(await redis.exists('developer:account:' + accountEmail)).toBe(0);
    await vi.waitFor(async () => expect((await reader.lookupKey(hash)).account.status).toBe('blocked'), { timeout: 1000 });
  } finally {
    for (const stop of active.splice(0)) stop();
    probe?.disconnect();
    await redis.del('developer:key:' + hash, 'developer:account:' + accountEmail);
    await redis.quit();
  }
});

it.skipIf(!primaryFixture || !backupFixture)('propagates to a reader on the other Redis endpoint within one second', async () => {
  assertLocalFixture(primaryFixture);
  assertLocalFixture(backupFixture);
  expect(new URL(primaryFixture).port).not.toBe(new URL(backupFixture).port);
  const primary = new Redis(primaryFixture, { lazyConnect: true });
  const backup = new Redis(backupFixture, { lazyConnect: true });
  const id = randomUUID();
  const hash = 'hash-' + id;
  const accountEmail = id + '@example.test';
  const accountRecord = { ...record, account_email: accountEmail };
  findDeveloperKeyByHash.mockResolvedValue(accountRecord);

  try {
    await Promise.all([primary.connect(), backup.connect()]);
    const reader = createKeyCache({ getRedis: () => primary });
    const writer = createKeyCache({ getRedis: () => backup, getStandbyRedisUrls: () => [primaryFixture] });
    start(reader);
    start(writer);
    await vi.waitFor(async () => {
      expect((await reader.lookupKey(hash)).revoked).toBe(false);
      expect((await writer.lookupKey(hash)).revoked).toBe(false);
      expect(await primary.exists('developer:key:' + hash)).toBe(1);
      expect(await backup.exists('developer:key:' + hash)).toBe(1);
    });

    findDeveloperKeyByHash.mockResolvedValue({ ...accountRecord, revoked_at: expiry });
    let updated = vi.waitFor(async () => {
      expect((await reader.lookupKey(hash)).revoked).toBe(true);
    }, { timeout: 1000 });
    await Promise.all([writer.invalidateKey(hash), updated]);

    // Simulate index eviction on the peer while its Redis key and L1 entry are hot.
    await primary.del('developer:account:' + accountEmail);
    getUser.mockResolvedValue({ ...user, status: 'blocked' });
    updated = vi.waitFor(async () => {
      expect((await reader.lookupKey(hash)).account.status).toBe('blocked');
    }, { timeout: 1000 });
    await Promise.all([writer.invalidateAccount(accountEmail), updated]);
    expect(await backup.exists('developer:account:' + accountEmail)).toBe(0);
  } finally {
    for (const stop of active.splice(0)) stop();
    await Promise.allSettled([primary, backup].map(async redis => {
      try { await redis.del('developer:key:' + hash, 'developer:account:' + accountEmail); }
      finally { redis.disconnect(); }
    }));
  }
});
