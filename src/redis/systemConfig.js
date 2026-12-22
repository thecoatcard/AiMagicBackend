/**
 * Redis-backed live system configuration.
 * Stored in a single hash: system:config
 * Allows admin to change runtime behaviour without restarting the server.
 */

import { getRedis } from './client.js';
import { PLANS } from '../config/plans.js';
import { commitSystemConfigDelta, initializeSystemConfig, getPersistentConfig } from '../db/config.js';
import { runScript } from './scripts.js';

const CONFIG_KEY = 'system:config';
const STAGING_KEY = '{system:config}:staging';
const REVISION_FIELD = '__revision';
export const DECISION_ROUTING_SETTING='gateway_decision_routing_enabled';
const DECISION_READ_DEADLINE_MS=300;
let decisionWrites=0,decisionWriteEpoch=0,decisionMinimumRevision=0,decisionUnconfirmed=false;
const RESERVED_FIELDS = new Set(['_id', 'updated_at', 'revision', REVISION_FIELD]);

// A failed staging write never deletes live settings. Both keys share one slot.
const PUBLISH_SYSTEM_CONFIG = `
local current = tonumber(redis.call('HGET', KEYS[1], '__revision'))
local incoming = tonumber(ARGV[1])
if current and incoming <= current then return 0 end
redis.call('DEL', KEYS[2])
redis.call('HSET', KEYS[2], '__revision', ARGV[1], unpack(ARGV, 2))
redis.call('RENAME', KEYS[2], KEYS[1])
return 1
`;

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
  // Default on, subordinate to the explicit deployment safety kill switch.
  [DECISION_ROUTING_SETTING]: '1',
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
async function getDecisionRoutingSetting() {
  if(decisionWrites||decisionUnconfirmed)throw configUnavailable();
  let timer;
  try{
    // A missing hash after Redis loss is not the same as an absent owner
    // override in a verified durable settings projection. Read both atomically.
    const client=getRedis();
    if(typeof client.status==='string'&&client.status!=='ready')throw configUnavailable();
    const result=await Promise.race([
      Promise.resolve().then(()=>client.hmget(CONFIG_KEY,REVISION_FIELD,DECISION_ROUTING_SETTING)),
      new Promise((_,reject)=>{timer=setTimeout(()=>reject(configUnavailable()),DECISION_READ_DEADLINE_MS);}),
    ]);
    const [revision,value]=Array.isArray(result)?result:[];
    if(decisionWrites||decisionUnconfirmed||typeof revision!=='string'||!/^\d+$/.test(revision)||
       !Number.isSafeInteger(Number(revision))||Number(revision)<decisionMinimumRevision||
       ![null,'0','1'].includes(value))throw configUnavailable();
    return value??'1';
  }finally{clearTimeout(timer);}
}

export async function getSystemConfig(key) {
  if(key===DECISION_ROUTING_SETTING)return getDecisionRoutingSetting();
  const value = await getRedis().hget(CONFIG_KEY, key);
  return value ?? DEFAULTS[key] ?? null;
}

// Per-instance cache for flags read on every request (maintenance, generation).
const cache = new Map();     // key -> { value, at }
const inflight = new Map();  // key -> Promise shared by concurrent misses
const RUNTIME_CONTROL_MAX_AGE_MS = 5_000;
const PREFERENCE_MAX_STALE_MS = 30_000;
const RUNTIME_CONTROLS = new Set([
  'maintenance_mode', 'generation_enabled', 'registration_enabled',
  'developer_api_enabled', 'developer_api_public', DECISION_ROUTING_SETTING,
]);

function configUnavailable(cause) {
  return Object.assign(new Error('Runtime configuration is temporarily unavailable.', { cause }), {
    code: 'SYSTEM_CONFIG_UNAVAILABLE', statusCode: 503,
  });
}

function withinAge(entry, now, limit) {
  if (!entry) return false;
  const age = now() - entry.at;
  return age >= 0 && age < limit;
}

/**
 * Runtime access, generation and quota decisions cannot use expired values.
 * Other preferences may fall back briefly when Redis fails, never indefinitely.
 */
export async function getSystemConfigCached(key, { maxAgeMs = 5000, now = Date.now } = {}) {
  const isControl = RUNTIME_CONTROLS.has(key) || key.startsWith('developer_api_hourly_');
  const freshMs = Math.min(maxAgeMs, isControl ? RUNTIME_CONTROL_MAX_AGE_MS : PREFERENCE_MAX_STALE_MS);
  const fallbackMs = isControl ? freshMs : PREFERENCE_MAX_STALE_MS;
  const hit = cache.get(key);
  if (withinAge(hit, now, freshMs)) return hit.value;

  let pending = inflight.get(key);
  if (!pending) {
    const p = getSystemConfig(key).then(
      (value) => {
        // A write invalidates any in-flight read; never return that older
        // value as a fresh decision or let it populate the cache.
        if (inflight.get(key) !== p) throw configUnavailable();
        cache.set(key, { value, at: now() });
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
    const latest = cache.get(key);
    if (withinAge(latest, now, fallbackMs)) return latest.value;
    throw configUnavailable(err);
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
  const { [REVISION_FIELD]: _, ...stored } = (await getRedis().hgetall(CONFIG_KEY)) ?? {};
  return { ...DEFAULTS, ...stored };
}

async function publishSystemConfig(doc, redis) {
  const revision = doc?.revision ?? 0;
  if (!doc || !Number.isSafeInteger(revision) || revision < 0) throw new Error('Invalid system settings snapshot');
  const flat = Object.entries(doc).filter(([key]) => !RESERVED_FIELDS.has(key))
    .flatMap(([key, value]) => [key, String(value)]);
  const outcome = await runScript(redis, PUBLISH_SYSTEM_CONFIG, 2, CONFIG_KEY, STAGING_KEY, String(revision), ...flat);
  if (outcome !== 0 && outcome !== 1) throw new Error('System settings publication not acknowledged');
  if (outcome === 1) clearSystemConfigCache();
}

/** Save in MongoDB before projecting the committed revision into Redis. */
async function commitSettings(updates, decisionEpoch=null) {
  const fields = Object.entries(updates);
  if (!fields.length) return;
  if (fields.some(([key]) => RESERVED_FIELDS.has(key))) throw new TypeError('Reserved settings field');
  const delta = Object.fromEntries(fields.map(([key, value]) => [key, String(value)]));
  let committed;
  try {
    committed = await commitSystemConfigDelta(delta);
    if (!committed || !Number.isSafeInteger(committed.revision) || committed.revision < 1) {
      throw new Error('System settings commit not acknowledged');
    }
    if(decisionEpoch!==null)decisionMinimumRevision=Math.max(decisionMinimumRevision,committed.revision);
  } catch (cause) {
    // A lost Mongo acknowledgement is ambiguous. Remain deterministic on
    // this process until a later confirmed write or durable reconciliation.
    if(decisionEpoch!==null)decisionUnconfirmed=true;
    throw Object.assign(new Error('Could not confirm that the settings were saved. Refresh before retrying.', { cause }), {
      statusCode: 503, code: 'SYSTEM_CONFIG_SAVE_UNCONFIRMED',
    });
  }
  try {
    await publishSystemConfig(committed, getRedis());
    // Any previous ambiguous concurrent write remains fenced until canonical
    // Mongo reconciliation confirms the latest revision.
    clearSystemConfigCache();
  } catch (cause) {
    throw Object.assign(new Error('Settings were saved but are not yet confirmed live. Refresh before retrying.', { cause }), {
      statusCode: 503, code: 'SYSTEM_CONFIG_PUBLISH_PENDING',
    });
  }
}
export async function setSystemConfig(updates) {
  // Runtime Decision control can only be changed by the dedicated owner
  // endpoint, not by the generic administrative system-settings writer.
  if(Object.hasOwn(updates,DECISION_ROUTING_SETTING))throw Object.assign(new Error('Use the owner Decision routing control'),{statusCode:403,code:'DECISION_CONTROL_ONLY'});
  return commitSettings(updates);
}
export async function setDecisionRoutingSetting(enabled){
  if(typeof enabled!=='boolean')throw new TypeError('Decision routing enabled must be boolean');
  const epoch=++decisionWriteEpoch;
  decisionWrites++;
  clearSystemConfigCache();
  try{return await commitSettings({[DECISION_ROUTING_SETTING]:enabled?'1':'0'},epoch);}
  finally{decisionWrites--;clearSystemConfigCache();}
}

/** Recover the live projection from MongoDB on startup, failover, or reconciliation. */
export async function loadSystemConfigFromDb(client) {
  const epoch=decisionWriteEpoch;
  const doc = await getPersistentConfig('system');
  if (!doc) return false;
  await publishSystemConfig(doc, client || getRedis());
  // Never clear a newer ambiguous mutation from an older concurrent sync.
  if(epoch===decisionWriteEpoch&&!decisionWrites){
    decisionUnconfirmed=false;
    decisionMinimumRevision=Math.max(decisionMinimumRevision,doc.revision??0);
    cache.delete(DECISION_ROUTING_SETTING);inflight.delete(DECISION_ROUTING_SETTING);
  }
  return true;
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
 * Initialize defaults and publish the canonical settings.
 * Concurrent administrator changes are not overwritten by boot defaults.
 * @param {import('ioredis').Redis} [client]
 */
export async function seedPlanLimitsToRedis(client) {
  const planLimits = Object.fromEntries(Object.entries(PLANS).map(([name, plan]) =>
    [`plan_limit_${name}`, String(plan.daily_requests)]));
  const doc = await initializeSystemConfig({ ...DEFAULTS, ...planLimits });
  await publishSystemConfig(doc, client || getRedis());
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
