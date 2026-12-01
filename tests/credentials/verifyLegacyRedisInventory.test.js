import { createHash } from 'node:crypto';
import Redis from 'ioredis';
import { describe, expect, it, vi } from 'vitest';
import { verifyLegacyRedisInventory } from '../../src/credentials/verifyLegacyRedisInventory.js';

const NOW = 1_800_000_000_000;
const DISABLED_SCORE = '253402300799000';
const ACTIVE_LIST = 'gemini_keys';
const COOLDOWN_SET = 'gemini_keys_cooldown';
const REVERSE_MAP = 'gemini_key_reverse';
const FIXTURE_REDIS_URL = process.env.LEGACY_INVENTORY_TEST_REDIS_URL;
const active = 'fixture-active-credential';
const cooldown = 'fixture-cooldown-credential';
const disabled = 'fixture-disabled-credential';
const extra = 'fixture-extra-credential';

function alias(key) {
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 6);
  return `${key.slice(0, 4)}…${digest}…${key.slice(-4)}`;
}

function source(expiresAt = NOW + 60_000) {
  return [
    { key: active, status: 'active' },
    { key: cooldown, status: 'cooldown', cooldown_until: new Date(expiresAt) },
    { key: disabled, status: 'disabled', last_reason: 'key_revoked' },
  ];
}

function fixture(activeRows, cooldownRows, aliases) {
  return { eval_ro: vi.fn().mockResolvedValue([
    0, activeRows.length, cooldownRows.length / 2, aliases.length / 2, 0,
    NOW, activeRows, cooldownRows, aliases,
  ]) };
}

function correctAliases(rows = source()) {
  return rows.flatMap(row => [alias(row.key), row.key]);
}

describe('legacy Redis inventory parity', () => {
  it('accepts exact active, cooldown, disabled, and alias state using a read-only snapshot', async () => {
    const redis = fixture([active], [cooldown, String(NOW + 60_000), disabled, DISABLED_SCORE], correctAliases());
    const result = await verifyLegacyRedisInventory(source(), redis);

    expect(result).toEqual({
      status: 'ready',
      mongo: { status: 'ready', scanned: 3, ready: 3, invalid: 0, duplicates: 0, limitExceeded: false },
      redis: { active: 1, cooldown: 2, aliases: 3, invalid: 0, limitExceeded: false },
      missing: 0, extra: 0, duplicates: 0, stateDrift: 0, expiredCooldowns: 0,
      aliasDrift: 0, aliasCollisions: 0,
    });
    expect(redis.eval_ro).toHaveBeenCalledOnce();
    expect(redis.eval_ro).toHaveBeenCalledWith(expect.any(String), 3, ACTIVE_LIST, COOLDOWN_SET, REVERSE_MAP, 10_000);
  });

  it('blocks missing, extra, repeated, and drifted memberships and differing alias slots', async () => {
    const redis = fixture(
      [active, active, extra],
      [active, String(NOW + 50_000), cooldown, String(NOW + 50_000)],
      [alias(active), active, alias(cooldown), extra, alias(extra), extra],
    );
    const result = await verifyLegacyRedisInventory(source(), redis);

    expect(result).toMatchObject({
      status: 'blocked', missing: 1, extra: 1, duplicates: 2, stateDrift: 1, aliasDrift: 3,
    });
    for (const key of [active, cooldown, disabled, extra]) {
      expect(JSON.stringify(result)).not.toContain(key);
      expect(JSON.stringify(result)).not.toContain(alias(key));
      expect(JSON.stringify(result)).not.toContain(createHash('sha256').update(key).digest('hex'));
    }
  });

  it('distinguishes permanent disablement from temporary cooldown', async () => {
    const redis = fixture([active], [
      cooldown, DISABLED_SCORE, disabled, String(NOW + 60_000),
    ], correctAliases());
    await expect(verifyLegacyRedisInventory(source(), redis)).resolves.toMatchObject({
      status: 'blocked', stateDrift: 2,
    });
  });

  it('requires reconciliation of expired Mongo cooldowns even when an old score still matches', async () => {
    const redis = fixture([active], [cooldown, String(NOW - 1), disabled, DISABLED_SCORE], correctAliases());
    await expect(verifyLegacyRedisInventory(source(NOW - 1), redis)).resolves.toMatchObject({
      status: 'blocked', expiredCooldowns: 1, stateDrift: 0,
    });
  });

  it('blocks invalid and repeated source records before reading Redis', async () => {
    const redis = { eval_ro: vi.fn() };
    await expect(verifyLegacyRedisInventory([
      { key: active, status: 'active' },
      { key: active, status: 'disabled' },
      { key: cooldown, status: 'cooldown' },
    ], redis)).resolves.toMatchObject({
      status: 'blocked', mongo: { invalid: 1, duplicates: 1 }, redis: null,
    });
    expect(redis.eval_ro).not.toHaveBeenCalled();
  });

  it('reports bounded snapshot failures without returning Redis entries', async () => {
    const rows = [{ key: active, status: 'active' }];
    const capped = { eval_ro: vi.fn().mockResolvedValue([1, 2, 0, 0]) };
    await expect(verifyLegacyRedisInventory(rows, capped, { maxRecords: 1 })).resolves.toMatchObject({
      status: 'blocked', redis: { active: 2, limitExceeded: true }, missing: 0,
    });
    const oversized = { eval_ro: vi.fn().mockResolvedValue([2, 1, 0, 1, 2]) };
    await expect(verifyLegacyRedisInventory(rows, oversized)).resolves.toMatchObject({
      status: 'blocked', redis: { invalid: 2, limitExceeded: false },
    });
    const invalidScore = fixture([], [active, 'inf'], [alias(active), active]);
    await expect(verifyLegacyRedisInventory(rows, invalidScore)).resolves.toMatchObject({
      status: 'blocked', redis: { invalid: 1 }, missing: 1,
    });
  });

  it('replaces Redis client failures with a fixed, sanitized error', async () => {
    const redis = { eval_ro: vi.fn().mockRejectedValue(new Error(active)) };
    await expect(verifyLegacyRedisInventory(source(), redis)).rejects.toMatchObject({
      message: 'Could not read legacy Redis credential inventory',
      code: 'CREDENTIAL_REDIS_INVENTORY_READ_FAILED',
    });
  });

  it.skipIf(!FIXTURE_REDIS_URL)('checks actual legacy data on a disposable loopback Redis 7', async () => {
    const url = new URL(FIXTURE_REDIS_URL);
    if (url.protocol !== 'redis:' || url.hostname !== '127.0.0.1' || !url.port ||
        url.username || url.password || url.search || url.hash) {
      throw new Error('Set LEGACY_INVENTORY_TEST_REDIS_URL to a disposable loopback Redis fixture with an explicit port');
    }
    const redis = new Redis(url.toString(), { connectTimeout: 1000, maxRetriesPerRequest: 0, retryStrategy: () => null });
    let ownsFixtureKeys = false;
    try {
      expect(await redis.exists(ACTIVE_LIST, COOLDOWN_SET, REVERSE_MAP)).toBe(0);
      ownsFixtureKeys = true;
      const expiresAt = Date.now() + 60_000;
      await redis.rpush(ACTIVE_LIST, active);
      await redis.zadd(COOLDOWN_SET, expiresAt, cooldown, DISABLED_SCORE, disabled);
      await redis.hset(REVERSE_MAP, ...correctAliases());

      await expect(verifyLegacyRedisInventory(source(expiresAt), redis)).resolves.toMatchObject({ status: 'ready' });
      await redis.rpush(ACTIVE_LIST, active);
      await expect(verifyLegacyRedisInventory(source(expiresAt), redis)).resolves.toMatchObject({
        status: 'blocked', duplicates: 1,
      });
      expect(await redis.llen(ACTIVE_LIST)).toBe(2);
      expect(await redis.zcard(COOLDOWN_SET)).toBe(2);
      expect(await redis.hlen(REVERSE_MAP)).toBe(3);
    } finally {
      try {
        if (ownsFixtureKeys) await redis.del(ACTIVE_LIST, COOLDOWN_SET, REVERSE_MAP);
      } finally {
        redis.disconnect();
      }
    }
  });
});
