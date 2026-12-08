/**
 * Redis-backed live system configuration.
 * Stored in a single hash: system:config
 * Allows admin to change runtime behaviour without restarting the server.
 */

import { getRedis } from './client.js';
import { PLANS } from '../config/plans.js';
import { savePersistentConfig, getPersistentConfig } from '../db/config.js';

const CONFIG_KEY = 'system:config';

// Default values — used when a key has not been set in Redis yet.
const DEFAULTS = {
  maintenance_mode:        '0',
  generation_enabled:      '1',
  registration_enabled:    '1',
  default_per_min:         '60',
  alert_failure_threshold: '10',
  alert_queue_threshold:   '100',
  alert_pool_low_threshold:'5',
  gen_temperature:         '',   // empty = use model default
  gen_max_tokens:          '',   // empty = use model default
  payment_upi_1:           '',
  payment_upi_2:           '',
  payment_qr_path:         '',
  payment_qr_file_id:      '',
  max_sessions_user:       '1',
  max_sessions_admin:      '3',
  // Email Notification Toggles (1=enabled, 0=disabled)
  email_security_enabled:  '1',
  email_status_enabled:    '1',
  email_tickets_enabled:   '1',
  email_quota_enabled:     '1',
  email_admin_alerts_enabled: '1',
  // Hivemind runtime gate (1=enabled, 0=disabled). Independent of env-based isHivemindEnabled().
  hivemind_enabled:        '1',
  // Queue based gateway fast path: '1' on for everyone, '0' off, '' follows GATEWAY_FAST_PATH.
  gateway_fast_path:       '',
  // Per-product gateway token limit overrides (JSON object: { "web": 500000, "flow": 300000, ... }).
  // Absent/empty = use hardcoded defaults from capabilityPolicy.js.
  gateway_token_limits:    '',
  // Developer API runtime gates may narrow the deployment env gates, never widen them.
  developer_api_enabled:   '1',
  developer_api_public:    '0',
};

/**
 * Get a single system config value from Redis.
 * Returns the DEFAULTS fallback if the key has never been set.
 */
export async function getSystemConfig(key) {
  const value = await getRedis().hget(CONFIG_KEY, key);
  return value ?? DEFAULTS[key] ?? null;
}

// Per-instance cache for flags read on every request (maintenance, generation).
const cache = new Map();     // key -> { value, at }
const inflight = new Map();  // key -> Promise shared by concurrent misses

/**
 * Cached read of one system config value. Concurrent misses share one Redis read.
 * A failed read returns the last known value if there is one, otherwise rethrows.
 * A rejected read is never kept, so the next caller retries Redis.
 */
export async function getSystemConfigCached(key, { maxAgeMs = 5000, now = Date.now } = {}) {
  const hit = cache.get(key);
  if (hit && now() - hit.at < maxAgeMs) return hit.value;

  let pending = inflight.get(key);
  if (!pending) {
    const p = getSystemConfig(key).then(
      (value) => {
        // Skip the write if the entry was invalidated while the read was in flight.
        if (inflight.get(key) === p) cache.set(key, { value, at: now() });
        return value;
      },
    ).finally(() => {
      if (inflight.get(key) === p) inflight.delete(key);
    });
    inflight.set(key, p);
    pending = p;
  }
  try {
    return await pending;
  } catch (err) {
    if (hit) return hit.value;
    throw err;
  }
}

/** Drop all cached flags (tests). */
export function clearSystemConfigCache() {
  cache.clear();
  inflight.clear();
}

/**
 * Get all system config values, merging stored values over defaults.
 */
export async function getAllSystemConfig() {
  const stored = (await getRedis().hgetall(CONFIG_KEY)) ?? {};
  return { ...DEFAULTS, ...stored };
}

/**
 * Set one or more system config values (all values stored as strings).
 * Persists ONLY the delta to MongoDB (per-field $set) so concurrent writers
 * don't stomp on each other's keys, and updates Redis.
 * @param {Record<string, string>} updates
 */
export async function setSystemConfig(updates) {
  const flat = [];
  const delta = {};
  for (const [k, v] of Object.entries(updates)) {
    const sv = String(v);
    flat.push(k, sv);
    delta[k] = sv;
  }
  if (flat.length > 0) {
    await getRedis().hset(CONFIG_KEY, ...flat);
    for (const k of Object.keys(delta)) { cache.delete(k); inflight.delete(k); }

    // Persist ONLY the delta to MongoDB. savePersistentConfig already uses
    // $set semantics, so passing just the changed fields means concurrent
    // updaters touching different keys won't overwrite each other.
    await savePersistentConfig('system', delta);
  }
}

/**
 * Load system configuration from MongoDB into Redis.
 * Called on server startup or during multi-Redis failover.
 *
 * Reconciles deletions: any field present in Redis but NOT in the Mongo
 * doc (and not a DEFAULTS-seeded field) is HDEL'd so stale keys don't
 * persist forever after a failover or admin removal.
 * @param {import('ioredis').Redis} [client] - optional client to target (defaults to active)
 */
export async function loadSystemConfigFromDb(client) {
  const redis = client || getRedis();
  const doc = await getPersistentConfig('system');
  if (doc) {
    const { _id, updated_at, ...config } = doc;

    // Reconcile: drop Redis fields that are no longer in Mongo
    // (but never drop DEFAULTS-seeded fields — those are always valid).
    const redisFields = (await redis.hkeys(CONFIG_KEY)) ?? [];
    const mongoFields = new Set(Object.keys(config));
    const toDelete = redisFields.filter(
      f => !mongoFields.has(f) && !(f in DEFAULTS)
    );
    if (toDelete.length > 0) {
      await redis.hdel(CONFIG_KEY, ...toDelete);
    }

    const flat = [];
    for (const [k, v] of Object.entries(config)) {
      flat.push(k, String(v));
    }
    if (flat.length > 0) {
      await redis.hset(CONFIG_KEY, ...flat);
    }
    clearSystemConfigCache();
    return true;
  }
  return false;
}

/** Is the system currently in maintenance mode? */
export async function isMaintenanceMode() {
  return (await getSystemConfigCached('maintenance_mode')) === '1';
}

/** Is content generation currently enabled? */
export async function isGenerationEnabled() {
  return (await getSystemConfigCached('generation_enabled')) === '1';
}

/** Is user registration (OTP request) currently enabled? */
export async function isRegistrationEnabled() {
  return (await getSystemConfig('registration_enabled')) === '1';
}

/**
 * Is hivemind context retrieval/storage enabled at runtime?
 * Defaults to true when the value is missing so existing deployments are unchanged.
 * Note: this is an additional gate on top of the env-based isHivemindEnabled().
 */
export async function isHivemindRuntimeEnabled() {
  const val = await getSystemConfig('hivemind_enabled');
  return val !== '0';
}

/**
 * Get the global default per-minute rate limit.
 * Falls back to 60 if unset or unparseable.
 */
export async function getDefaultPerMin() {
  const val = await getSystemConfig('default_per_min');
  return parseInt(val, 10) || 60;
}

/**
 * Get the max concurrent sessions allowed for a standard user.
 */
export async function getMaxSessionsUser() {
  const val = await getSystemConfig('max_sessions_user');
  return parseInt(val, 10) || 1;
}

/**
 * Get the max concurrent sessions allowed for an admin/owner.
 */
export async function getMaxSessionsAdmin() {
  const val = await getSystemConfig('max_sessions_admin');
  return parseInt(val, 10) || 3;
}

/**
 * Get the daily request limit for a plan.
 * Checks Redis for an admin override; falls back to plans.js constant.
 * @param {string} plan
 */
export async function getPlanDailyLimit(plan) {
  const key = `plan_limit_${plan}`;
  const stored = await getRedis().hget(CONFIG_KEY, key);
  if (stored !== null && stored !== '') {
    const parsed = parseInt(stored, 10);
    if (!isNaN(parsed)) return parsed;
  }
  return PLANS[plan]?.daily_requests ?? PLANS.free.daily_requests;
}

/**
 * Seed plan limits to Redis from plans.js on startup.
 * Only sets keys that are not already stored (preserves admin overrides).
 * @param {import('ioredis').Redis} [client]
 */
export async function seedPlanLimitsToRedis(client) {
  const redis = client || getRedis();
  for (const [planName, planDef] of Object.entries(PLANS)) {
    const key = `plan_limit_${planName}`;
    const existing = await redis.hget(CONFIG_KEY, key);
    if (!existing) {
      await redis.hset(CONFIG_KEY, key, String(planDef.daily_requests));
    }
  }
  // Sync the final state up to MongoDB
  const current = await getAllSystemConfig();
  await savePersistentConfig('system', current);
}

/**
 * Record a failure tick for failure-rate tracking.
 * Uses per-minute buckets keyed by ISO timestamp (minute precision).
 * Buckets expire after 1 hour automatically.
 */
export async function recordFailureRateTick() {
  const redis = getRedis();
  const bucket = `failure_rate:${new Date().toISOString().slice(0, 16)}`; // e.g. failure_rate:2026-04-15T09:23
  await redis.incr(bucket);
  await redis.expire(bucket, 3600);
}

/**
 * Get the total failure count across the last N minutes.
 * @param {number} windowMinutes
 */
export async function getFailureRateCount(windowMinutes = 5) {
  const redis = getRedis();
  const now = new Date();
  const buckets = [];
  for (let i = 0; i < windowMinutes; i++) {
    const t = new Date(now - i * 60_000);
    buckets.push(`failure_rate:${t.toISOString().slice(0, 16)}`);
  }
  if (buckets.length === 0) return 0;
  const counts = await redis.mget(...buckets);
  return counts.reduce((sum, c) => sum + (parseInt(c, 10) || 0), 0);
}

/**
 * Bust all per-user limits caches.
 * Call after changing plan limits or default_per_min so changes take effect within seconds.
 * @returns {number} number of keys deleted
 */
export async function bustAllUserCaches() {
  const redis = getRedis();
  const stream = redis.scanStream({ match: 'user_limits_cache:*', count: 100 });
  const keysToDelete = [];

  await new Promise((resolve, reject) => {
    stream.on('data', keys => keysToDelete.push(...keys));
    stream.on('end', resolve);
    stream.on('error', reject);
  });

  if (keysToDelete.length > 0) {
    // Delete in batches of 100 to avoid oversized commands
    for (let i = 0; i < keysToDelete.length; i += 100) {
      await redis.del(...keysToDelete.slice(i, i + 100));
    }
  }

  return keysToDelete.length;
}

/**
 * Get per-product gateway token limit overrides.
 * Returns null when no override is set, so callers fall back to hardcoded defaults.
 * @returns {Record<string, number> | null} e.g. { web: 500000, flow: 300000 }
 */
export async function getGatewayTokenLimits() {
  const raw = await getSystemConfig('gateway_token_limits');
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const limits = {};
      for (const [product, value] of Object.entries(parsed)) {
        if (typeof product === 'string' && Number.isFinite(value) && value >= 1) {
          limits[product] = Math.round(value);
        }
      }
      return Object.keys(limits).length > 0 ? limits : null;
    }
  } catch { /* stored JSON is invalid; treat as no override */ }
  return null;
}
