import { getRedis } from './client.js';
import { runScript } from './scripts.js';
import { config } from '../config.js';
import { notifyAdminKeyPoolLow } from '../services/notifications.js';
import { upsertApiKey, removeApiKey as removeKeyFromDb, getAllApiKeys, getApiKey, incrementApiKeyStats } from '../db/apiKeys.js';
import { createHash } from 'crypto';

const KEY_POOL_LOW_THRESHOLD = parseInt(process.env.KEY_POOL_LOW_THRESHOLD || '5', 10);
const AUTO_RESTORE_THRESHOLD = parseInt(process.env.AUTO_RESTORE_THRESHOLD || '30', 10);

import { ACTIVE_LIST, COOLDOWN_ZSET, KEY_STATS_HASH, KEY_REVERSE_MAP, KEY_POOL_ENCRYPTED as ENCRYPTED } from './keyPoolNames.js';
// Score used to permanently disable a key (year 9999)
const DISABLED_SCORE = 253402300799000;

const COMPROMISED_REASONS = new Set(['key_leaked', 'key_revoked']);
const REASON_STATUS = { key_leaked: 'leaked', key_revoked: 'revoked', key_restricted: 'restricted', key_invalid: 'invalid' };
const RESTRICTED_REASONS = new Set([
  'API_KEY_SERVICE_BLOCKED', 'API_KEY_HTTP_REFERRER_BLOCKED', 'API_KEY_IP_ADDRESS_BLOCKED',
  'API_KEY_ANDROID_APP_BLOCKED', 'API_KEY_IOS_APP_BLOCKED',
]);

// Atomic LREM-from-active + ZADD-to-cooldown. Prevents the key from being
// "lost" if the process crashes between the two ops.
const COOLDOWN_LUA = `
  local existing = redis.call('ZSCORE', KEYS[2], ARGV[1])
  if existing and tonumber(existing) >= tonumber(ARGV[2]) then return 0 end
  redis.call('LREM', KEYS[1], 0, ARGV[1])
  redis.call('ZADD', KEYS[2], ARGV[2], ARGV[1])
  return 1
`;

// Atomic LREM-from-active + ZADD-with-DISABLED_SCORE-to-cooldown.
// Disabled keys are stored in the same cooldown ZSET with a far-future score.
const DISABLE_LUA = `
  redis.call('LREM', KEYS[1], 0, ARGV[1])
  redis.call('ZADD', KEYS[2], ARGV[2], ARGV[1])
  return 1
`;

// Atomic ZREM-from-cooldown + LPUSH-to-active.
const ENABLE_LUA = `
  redis.call('ZREM', KEYS[1], ARGV[1])
  redis.call('LREM', KEYS[2], 0, ARGV[1])
  redis.call('LPUSH', KEYS[2], ARGV[1])
  return 1
`;

// Encrypted mode only: a pool ID that is absent from the reverse map was removed.
// ARGV[1] is the pool ID and the last ARGV is its alias. Late callers (an
// in-flight cooldown) must not bring a removed ID back into the pool.
const REVERSE_GUARD = `if redis.call('HGET', KEYS[3], ARGV[#ARGV]) ~= ARGV[1] then return 0 end
`;

function evalPoolScript(redis, script, keys, key, ...args) {
  if (!ENCRYPTED) return runScript(redis, script, keys.length, ...keys, key, ...args);
  return runScript(redis, REVERSE_GUARD + script, keys.length + 1, ...keys, KEY_REVERSE_MAP, key, ...args, maskKey(key));
}

/**
 * Mask a key for display: first 4 + short hash + last 4.
 * Uses SHA256 to avoid collisions between keys sharing the same prefix/suffix.
 */
function maskKey(key) {
  if (!key || key.length <= 8) return '****';
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 6);
  return key.slice(0, 4) + '…' + hash + '…' + key.slice(-4);
}

/**
 * Resolve a masked key back to the actual raw key using the reverse lookup hash.
 * O(1) instead of O(N) — no scanning required.
 * Returns null if no match is found.
 */
export async function resolveRawKey(maskedKey) {
  if (!maskedKey.includes('…')) return maskedKey;
  const raw = await getRedis().hget(KEY_REVERSE_MAP, maskedKey);
  return raw || null;
}

/**
 * Register a key in the reverse lookup hash (masked → raw).
 */
async function registerReverseLookup(key) {
  const masked = maskKey(key);
  await getRedis().hset(KEY_REVERSE_MAP, masked, key);
}

/**
 * Check if the key pool is exhausted (circuit breaker).
 * Returns true if no active keys AND no cooldown keys expiring within 5s.
 */
export async function isPoolExhausted() {
  const redis = getRedis();
  const [activeCount, nearExpiry] = await Promise.all([
    redis.llen(ACTIVE_LIST),
    redis.zrangebyscore(COOLDOWN_ZSET, 0, Date.now() + 5000, 'LIMIT', 0, 1),
  ]);
  return activeCount === 0 && nearExpiry.length === 0;
}

/**
 * Lease a key by rotating the active list (RPOPLPUSH onto itself).
 * The key moves from the tail to the head but stays in the list while in use,
 * so concurrent requests never see an empty pool. RPOPLPUSH (not LMOVE) keeps
 * Redis < 6.2 working. Returns null if no keys are available.
 */
export async function getKey() {
  return getRedis().rpoplpush(ACTIVE_LIST, ACTIVE_LIST);
}

/**
 * Release a key after use. The key never left the active list, so this is a
 * no-op for it (the LPOS check skips the push, no duplicates). It only re-adds
 * a key that was removed from the list, and never one that is cooled down,
 * disabled or removed from the reverse map.
 */
export async function returnKey(key) {
  const redis = getRedis();
  const luaScript = `
    if redis.call('HGET', KEYS[3], ARGV[2]) ~= ARGV[1] then return 0 end
    if redis.call('ZSCORE', KEYS[2], ARGV[1]) ~= false then return 0 end
    local exists = redis.call('LPOS', KEYS[1], ARGV[1])
    if exists == false then
      redis.call('LPUSH', KEYS[1], ARGV[1])
      return 1
    end
    return 0
  `;
  await runScript(redis, luaScript, 3, ACTIVE_LIST, COOLDOWN_ZSET, KEY_REVERSE_MAP, key, maskKey(key));
}

/**
 * Move a key to the cooldown ZSET with an expiry timestamp.
 * @param {string} key
 * @param {number} ttlMs - duration in ms (use DISABLED_SCORE for permanent disable)
 * @param {string} [reason] - why the key was cooled down (e.g. '429', '503', 'admin')
 */
export async function cooldownKey(key, ttlMs, reason = 'unknown') {
  const expireAt = Date.now() + ttlMs;
  const redis = getRedis();
  const changed = await evalPoolScript(redis, COOLDOWN_LUA, [ACTIVE_LIST, COOLDOWN_ZSET], key, expireAt);

  // A late weaker result is not allowed to undo a disable or a longer cooldown.
  if (changed === 1) await upsertApiKey(key, { status: 'cooldown', cooldownUntil: new Date(expireAt), reason });

  checkPoolLow(redis).catch(() => {});
}

/**
 * Permanently disable a key (moves to cooldown with far-future score).
 * @param {string} key
 * @param {string} [reason] - why the key was disabled (e.g. 'key_invalid', 'admin')
 */
export async function disableKey(key, reason = 'unknown') {
  const redis = getRedis();
  const rawKey = await resolveRawKey(key);
  if (!rawKey) return; // Key not found in any pool
  await evalPoolScript(redis, DISABLE_LUA, [ACTIVE_LIST, COOLDOWN_ZSET], rawKey, DISABLED_SCORE);

  // A compromised verdict must not be downgraded by a later, weaker failure reason.
  const stored = await getApiKey(rawKey);
  const finalReason = COMPROMISED_REASONS.has(stored?.last_reason) && !COMPROMISED_REASONS.has(reason) ? stored.last_reason : reason;
  await upsertApiKey(rawKey, { status: 'disabled', reason: finalReason });

  checkPoolLow(redis).catch(() => {});
}

async function checkPoolLow(redis) {
  const activeCount = await redis.llen(ACTIVE_LIST);

  // 1. Auto-reactivate temporary cooldowns if pool is running low (FIX-5)
  // This helps maintain availability during traffic spikes or transient errors.
  if (activeCount <= AUTO_RESTORE_THRESHOLD) {
    const restored = await restoreExpiredKeys();
    if (restored > 0) {
      console.info(`[keyPool] Auto-restored ${restored} keys (active count: ${activeCount})`);
    }
  }

  // 2. Alert admin if pool is critically low
  if (activeCount <= KEY_POOL_LOW_THRESHOLD) {
    notifyAdminKeyPoolLow({ activeCount, threshold: KEY_POOL_LOW_THRESHOLD });
  }
}

/**
 * Re-enable a disabled/cooled-down key — moves it back to the active pool.
 */
export async function enableKey(key) {
  const redis = getRedis();
  const rawKey = await resolveRawKey(key);
  if (!rawKey) return; // Key not found in any pool
  const stored = await getApiKey(rawKey);
  if (COMPROMISED_REASONS.has(stored?.last_reason)) {
    const error = new Error('Compromised credentials cannot be re-enabled; replace this key');
    error.statusCode = 409;
    error.code = 'KEY_QUARANTINED';
    throw error;
  }
  await evalPoolScript(redis, ENABLE_LUA, [COOLDOWN_ZSET, ACTIVE_LIST], rawKey);

  // Sync to MongoDB
  await upsertApiKey(rawKey, { status: 'active' });
}

/**
 * Check whether a pool entry (raw key or credential ID) is already registered in Redis.
 */
export async function isKeyInPool(key) {
  const redis = getRedis();
  const [resolved, cooldownScore] = await Promise.all([
    resolveRawKey(maskKey(key)),
    redis.zscore(COOLDOWN_ZSET, key),
  ]);
  return resolved === key || (cooldownScore !== null && cooldownScore !== undefined);
}

/**
 * Add an encrypted credential ID to the legacy Redis pool (encrypted mode only).
 */
export async function addLegacyCredentialId(credentialId) {
  if (!ENCRYPTED) {
    const error = new Error('Encrypted legacy credential pool is not active');
    error.code = 'ENCRYPTED_POOL_DISABLED';
    throw error;
  }
  const redis = getRedis();
  const masked = maskKey(credentialId);
  const luaScript = `
    local active = redis.call('LPOS', KEYS[1], ARGV[1])
    if active ~= false then
      redis.call('HSET', KEYS[3], ARGV[2], ARGV[1])
      return 1
    end
    local cooldown = redis.call('ZSCORE', KEYS[2], ARGV[1])
    if cooldown ~= false then
      redis.call('HSET', KEYS[3], ARGV[2], ARGV[1])
      return 2
    end
    redis.call('HSET', KEYS[3], ARGV[2], ARGV[1])
    redis.call('RPUSH', KEYS[1], ARGV[1])
    return 0
  `;
  const result = await redis.eval(luaScript, 3, ACTIVE_LIST, COOLDOWN_ZSET, KEY_REVERSE_MAP, credentialId, masked);
  if (result === 1) return { added: false, reason: 'already_active' };
  if (result === 2) return { added: false, reason: 'in_cooldown' };
  return { added: true };
}

/**
 * Add a new key to the active pool (only if not already present).
 * Uses a Lua script to make the check-and-insert atomic.
 */
export async function addKey(key) {
  if (ENCRYPTED) {
    const error = new Error('Raw provider keys cannot be imported in encrypted credential mode');
    error.code = 'RAW_KEY_IMPORT_DISABLED';
    throw error;
  }
  const redis = getRedis();

  // Atomic: check both active list and cooldown ZSET, then push if absent
  const luaScript = `
    local active = redis.call('LPOS', KEYS[1], ARGV[1])
    if active ~= false then return 1 end
    local cooldown = redis.call('ZSCORE', KEYS[2], ARGV[1])
    if cooldown ~= false then return 2 end
    redis.call('RPUSH', KEYS[1], ARGV[1])
    return 0
  `;

  const result = await redis.eval(luaScript, 2, ACTIVE_LIST, COOLDOWN_ZSET, key);

  if (result === 1) return { added: false, reason: 'already_active' };
  if (result === 2) return { added: false, reason: 'in_cooldown' };
  
  // Register reverse lookup and sync to MongoDB
  await registerReverseLookup(key);
  await upsertApiKey(key, { status: 'active' });
  
  return { added: true };
}

/**
 * Remove a key from all Redis lists, its stats, and MongoDB.
 */
export async function removeKey(key) {
  const redis = getRedis();
  const rawKey = await resolveRawKey(key);
  if (!rawKey) return { removed: false };
  const masked = maskKey(rawKey);
  if (!ENCRYPTED) await removeKeyFromDb(rawKey);
  await redis.hdel(KEY_REVERSE_MAP, masked);
  await Promise.all([
    redis.lrem(ACTIVE_LIST, 0, rawKey),
    redis.zrem(COOLDOWN_ZSET, rawKey),
    redis.hdel(KEY_STATS_HASH, masked),
  ]);
  // Encrypted mode: Redis first, so a late cooldown cannot revive the ID
  // (the reverse map is already gone and the Lua guard rejects it).
  if (ENCRYPTED) await removeKeyFromDb(rawKey);
  return { removed: true };
}

/**
 * Drop a credential ID whose record is gone or disabled from Redis only.
 * No DB write: the record is already unavailable. Encrypted mode only.
 */
export async function evictUnavailableKey(key) {
  if (!ENCRYPTED) return;
  const redis = getRedis();
  await redis.hdel(KEY_REVERSE_MAP, maskKey(key));
  await Promise.all([redis.lrem(ACTIVE_LIST, 0, key), redis.zrem(COOLDOWN_ZSET, key)]);
}

// Encrypted mode: remove cooldown entries that are no longer in the reverse map
// (removed IDs) before they can be moved back to the active list.
async function dropOrphanedCooldowns(redis, maxScore) {
  if (!ENCRYPTED) return;
  const ids = await redis.zrangebyscore(COOLDOWN_ZSET, 0, maxScore);
  if (ids.length === 0) return;
  const aliases = await redis.hmget(KEY_REVERSE_MAP, ...ids.map(maskKey));
  const orphans = ids.filter((id, i) => aliases[i] !== id);
  if (orphans.length > 0) await redis.zrem(COOLDOWN_ZSET, ...orphans);
}

/**
 * Move expired cooldown keys back to the active pool.
 * Called on a background interval.
 */
export async function restoreExpiredKeys() {
  const redis = getRedis();
  const now = Date.now();
  await dropOrphanedCooldowns(redis, now);

  // Atomic Lua: ZRANGEBYSCORE + ZREM + LPUSH in one shot to avoid
  // the TOCTOU window where the same key gets restored twice by two callers.
  const luaScript = `
    local keys = redis.call('ZRANGEBYSCORE', KEYS[1], 0, ARGV[1])
    if #keys == 0 then return 0 end
    for _, k in ipairs(keys) do
      redis.call('ZREM', KEYS[1], k)
      redis.call('LPUSH', KEYS[2], k)
    end
    return #keys
  `;

  return redis.eval(luaScript, 2, COOLDOWN_ZSET, ACTIVE_LIST, now);
}

/**
 * List all keys: active (masked) + cooldown with remaining TTL.
 */
export async function listKeys() {
  const redis = getRedis();
  const now = Date.now();

  const [activeKeys, cooldownEntries, statsRaw, storedKeys] = await Promise.all([
    redis.lrange(ACTIVE_LIST, 0, -1),
    redis.zrangebyscore(COOLDOWN_ZSET, '-inf', '+inf', 'WITHSCORES'),
    redis.hgetall(KEY_STATS_HASH),
    getAllApiKeys(),
  ]);
  const stored = new Map(storedKeys.map(entry => [entry.key, entry]));
  const lastTestOf = k => {
    const test = stored.get(k)?.last_test;
    return test ? { category: categorizeTestResult(test.status, test.reason), ok: test.ok, status: test.status, latency_ms: test.latency_ms, model: test.model, tested_at: test.at } : null;
  };

  const stats = {};
  for (const [k, v] of Object.entries(statsRaw)) {
    try { stats[k] = JSON.parse(v); } catch { stats[k] = { calls: 0, success: 0, fail: 0 }; }
  }
  const defaultStats = { calls: 0, success: 0, fail: 0 };

  const active = activeKeys.map(k => {
    const masked = maskKey(k);
    return {
      key: masked,
      status: 'active',
      stats: stats[masked] ?? defaultStats,
      lastTest: lastTestOf(k),
    };
  });

  const cooldown = [];
  for (let i = 0; i < cooldownEntries.length; i += 2) {
    const k = cooldownEntries[i];
    const score = parseInt(cooldownEntries[i + 1], 10);
    const permanent = score === DISABLED_SCORE;
    const masked = maskKey(k);
    const reason = stored.get(k)?.last_reason ?? null;
    cooldown.push({
      key: masked,
      status: permanent ? (REASON_STATUS[reason] ?? 'disabled') : 'cooldown',
      reason,
      lastTest: lastTestOf(k),
      cooldownRemainingMs: permanent ? null : Math.max(0, score - now),
      stats: stats[masked] ?? defaultStats,
    });
  }

  return { active, cooldown };
}

export function classifyKeyFailure(result) {
  const error = result.data?.error;
  const message = error?.message ?? '';
  const reasons = (error?.details ?? []).map(detail => detail?.reason).filter(Boolean);
  if (/leaked/i.test(message)) return 'key_leaked';
  if (/revoked|expired|suspended/i.test(message) || reasons.some(r => r === 'API_KEY_EXPIRED' || r === 'CONSUMER_SUSPENDED')) return 'key_revoked';
  if (result.status === 401 || reasons.includes('API_KEY_INVALID') || /api key not valid|invalid api key/i.test(message)) return 'key_invalid';
  if (reasons.some(r => RESTRICTED_REASONS.has(r)) ||
      /api key.{0,80}restricted|requests from (?:referr?er|ip address).*blocked/i.test(message)) return 'key_restricted';
  // A bare 403 can also mean this project cannot use the selected model.
  // Disable a credential only when the provider identifies a key problem.
  return null;
}

export function categorizeTestResult(status, reason) {
  if (status === 200) return 'healthy';
  if (reason) return REASON_STATUS[reason];
  if (status === 429) return 'rate_limited';
  return 'inconclusive';
}

/**
 * Clear all temporary cooldowns, restoring those keys to the active pool.
 * Permanently disabled keys (DISABLED_SCORE) are left untouched.
 * @returns {number} number of keys restored
 */
export async function clearAllCooldowns() {
  const redis = getRedis();

  await dropOrphanedCooldowns(redis, DISABLED_SCORE - 1);

  // Restore only keys with score < DISABLED_SCORE (i.e. temporary cooldowns)
  const luaScript = `
    local keys = redis.call('ZRANGEBYSCORE', KEYS[1], 0, ARGV[1])
    if #keys == 0 then return 0 end
    for _, k in ipairs(keys) do
      redis.call('ZREM', KEYS[1], k)
      redis.call('LPUSH', KEYS[2], k)
    end
    return #keys
  `;
  const maxScore = String(DISABLED_SCORE - 1);
  return redis.eval(luaScript, 2, COOLDOWN_ZSET, ACTIVE_LIST, maxScore);
}

/**
 * Get current key pool statistics broken down by state.
 * @returns {{ active: number, cooldown: number, disabled: number, total: number }}
 */
export async function getPoolStats() {
  const redis = getRedis();

  const [activeCount, cooldownCount, disabledCount] = await Promise.all([
    redis.llen(ACTIVE_LIST),
    redis.zcount(COOLDOWN_ZSET, 0, DISABLED_SCORE - 1),
    redis.zcount(COOLDOWN_ZSET, DISABLED_SCORE, DISABLED_SCORE),
  ]);

  return {
    active:   activeCount,
    cooldown: cooldownCount,
    disabled: disabledCount,
    total:    activeCount + cooldownCount + disabledCount,
  };
}

/**
 * Seed the Redis key pool from the GEMINI_KEYS env var.
 * Skips keys that are already present (active or cooldown).
 */
export async function seedKeysFromEnv(keys) {
  if (ENCRYPTED) return; // Environment keys are plaintext; stage them with the credential tooling instead.
  // Use Promise.allSettled to seed all keys concurrently
  await Promise.allSettled(keys.map(key => addKey(key)));
}

/**
 * Load all API keys from MongoDB and rebuild the Redis key pool.
 * Validates that MongoDB returned data before clearing Redis to prevent data loss.
 * @param {import('ioredis').Redis} [client]
 */
export async function syncApiKeysWithDb(client) {
  const redis = client || getRedis();
  let keys;
  try {
    keys = await getAllApiKeys();
  } catch (err) {
    console.error('[keyPool] MongoDB query failed during sync, keeping existing Redis state:', err.message);
    return false;
  }

  if (ENCRYPTED && keys?.length === 0) {
    // The query succeeded and no legacy credential is left, so Redis must not
    // keep IDs for records that were removed.
    await redis.del(ACTIVE_LIST, COOLDOWN_ZSET, KEY_REVERSE_MAP);
    return true;
  }

  if (!keys || keys.length === 0) {
    // Check if Redis already has keys — if so, don't wipe them
    const existingCount = await redis.llen(ACTIVE_LIST);
    const cooldownCount = await redis.zcard(COOLDOWN_ZSET);
    if (existingCount + cooldownCount > 0) {
      console.warn('[keyPool] MongoDB returned 0 keys but Redis has', existingCount + cooldownCount, '— keeping Redis state');
      return false;
    }
    return false;
  }

  const now = Date.now();

  // Shadow swap pattern: build into temporary keys, then atomically rename.
  // This prevents data loss if the process crashes mid-rebuild.
  const TMP_ACTIVE = `${ACTIVE_LIST}_tmp_${now}`;
  const TMP_COOLDOWN = `${COOLDOWN_ZSET}_tmp_${now}`;
  const TMP_REVERSE = `${KEY_REVERSE_MAP}_tmp_${now}`;

  const pipeline = redis.pipeline();
  // Clean up any stale temp keys from a previous crash
  pipeline.del(TMP_ACTIVE, TMP_COOLDOWN, TMP_REVERSE);

  for (const k of keys) {
    // Register reverse lookup
    const masked = maskKey(k.key);
    pipeline.hset(TMP_REVERSE, masked, k.key);

    if (k.status === 'active') {
      pipeline.rpush(TMP_ACTIVE, k.key);
    } else if (k.status === 'disabled') {
      pipeline.zadd(TMP_COOLDOWN, DISABLED_SCORE, k.key);
    } else if (k.status === 'cooldown' && k.cooldown_until) {
      const until = new Date(k.cooldown_until).getTime();
      if (until > now) {
        pipeline.zadd(TMP_COOLDOWN, until, k.key);
      } else {
        // Cooldown expired while server was offline — restore to active
        pipeline.rpush(TMP_ACTIVE, k.key);
      }
    }
  }
  await pipeline.exec();

  // Atomic swap: RENAME temp keys to real keys (or DEL if temp is empty)
  const swapPipeline = redis.pipeline();
  swapPipeline.rename(TMP_REVERSE, KEY_REVERSE_MAP);
  // RENAME fails if source key doesn't exist, so check first
  const [tmpActiveLen, tmpCooldownLen] = await Promise.all([
    redis.llen(TMP_ACTIVE),
    redis.zcard(TMP_COOLDOWN),
  ]);
  if (tmpActiveLen > 0) {
    swapPipeline.rename(TMP_ACTIVE, ACTIVE_LIST);
  } else {
    swapPipeline.del(ACTIVE_LIST, TMP_ACTIVE);
  }
  if (tmpCooldownLen > 0) {
    swapPipeline.rename(TMP_COOLDOWN, COOLDOWN_ZSET);
  } else {
    swapPipeline.del(COOLDOWN_ZSET, TMP_COOLDOWN);
  }
  await swapPipeline.exec();

  return true;
}

/**
 * Record a successful API call for a key (by masked key).
 * Uses atomic Lua script to prevent race conditions under concurrency.
 * Persists to MongoDB simultaneously so stats survive Redis restarts.
 * @param {string} maskedKey
 */
export async function recordKeySuccess(maskedKey) {
  const lua = `
    local raw = redis.call('HGET', KEYS[1], ARGV[1])
    local stats
    if raw then
      stats = cjson.decode(raw)
    else
      stats = { calls = 0, success = 0, fail = 0 }
    end
    stats.calls = stats.calls + 1
    stats.success = stats.success + 1
    redis.call('HSET', KEYS[1], ARGV[1], cjson.encode(stats))
    return 1
  `;
  await getRedis().eval(lua, 1, KEY_STATS_HASH, maskedKey);
  // Persist to MongoDB (fire-and-forget, don't block the response)
  persistStatToMongo(maskedKey, { calls: 1, success: 1 }).catch(() => {});
}

/**
 * Record a failed API call for a key (by masked key).
 * Uses atomic Lua script to prevent race conditions under concurrency.
 * Persists to MongoDB simultaneously so stats survive Redis restarts.
 * @param {string} maskedKey
 */
export async function recordKeyFailure(maskedKey) {
  const lua = `
    local raw = redis.call('HGET', KEYS[1], ARGV[1])
    local stats
    if raw then
      stats = cjson.decode(raw)
    else
      stats = { calls = 0, success = 0, fail = 0 }
    end
    stats.calls = stats.calls + 1
    stats.fail = stats.fail + 1
    redis.call('HSET', KEYS[1], ARGV[1], cjson.encode(stats))
    return 1
  `;
  await getRedis().eval(lua, 1, KEY_STATS_HASH, maskedKey);
  // Persist to MongoDB (fire-and-forget, don't block the response)
  persistStatToMongo(maskedKey, { calls: 1, fail: 1 }).catch(() => {});
}

/**
 * Persist a stats increment to MongoDB atomically.
 * Uses the pool entry from the reverse map (raw key, or credential ID in encrypted mode).
 */
async function persistStatToMongo(maskedKey, inc) {
  const rawKey = await resolveRawKey(maskedKey);
  if (!rawKey) return;
  await incrementApiKeyStats(rawKey, inc);
}

/**
 * Get all per-key stats.
 * @returns {Promise<Record<string, { calls: number, success: number, fail: number }>>}
 */
export async function getAllKeyStats(redis = getRedis()) {
  const raw = await redis.hgetall(KEY_STATS_HASH);
  const result = {};
  for (const [k, v] of Object.entries(raw)) {
    try { result[k] = JSON.parse(v); } catch { result[k] = { calls: 0, success: 0, fail: 0 }; }
  }
  return result;
}
