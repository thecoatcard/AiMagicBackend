import { createHash, randomUUID } from 'node:crypto';
import { getRedis } from '../redis/client.js';
import { getUser } from '../db/users.js';
import { chargeLegacyUsage, finishLegacyRefund, stageLegacyUsageRefund } from '../db/legacyUsageReceipts.js';
import { getDailyLimit } from '../config/plans.js';
import { notifyQuotaWarning } from '../services/notifications.js';
import { getDefaultPerMin, getPlanDailyLimit } from '../redis/systemConfig.js';

const LIMITS_CACHE_TTL_S  = 300; // 5-minute cache for user rate-limit data

// Counter values keep their existing Redis representation. Co-expiring markers
// identify the exact window for a later failure, even after a rotation.
const ATOMIC_RATE_CHECK_LUA = `
  local function checked(key, marker, limit, ttl, incr)
    local existing = redis.call('GET', key)
    local current = tonumber(existing or '0')
    if current + incr > limit then
      local seconds = redis.call('TTL', key)
      return -1, (seconds > 0 and seconds) or ttl
    end
    local next = redis.call('INCRBY', key, incr)
    local ms = redis.call('PTTL', key)
    if ms < 0 then
      ms = ttl * 1000
      redis.call('PEXPIRE', key, ms)
    end
    local tag = redis.call('GET', marker)
    if not existing or not tag or redis.call('PTTL', marker) ~= ms then
      tag = ARGV[4]
      redis.call('SET', marker, tag, 'PX', math.max(1, ms))
    end
    return next, math.ceil(ms / 1000), tag
  end
  local incr = tonumber(ARGV[3])
  local minCount, minTtl, minuteWindow = checked(KEYS[1], KEYS[3], tonumber(ARGV[1]), 60, incr)
  if minCount == -1 then return {minCount, minTtl, 0, 0} end
  local dayCount, dayTtl, dailyWindow = checked(KEYS[2], KEYS[4], tonumber(ARGV[2]), 86400, incr)
  if dayCount == -1 then
    redis.call('DECRBY', KEYS[1], incr)
    return {minCount, minTtl, dayCount, dayTtl}
  end
  return {minCount, minTtl, dayCount, dayTtl, minuteWindow, dailyWindow}
`;

function rateKeys(email) {
  return [`rate:${email}:min`, `rate:${email}:day`, `rate:${email}:min:window`, `rate:${email}:day:window`];
}

export const LEGACY_REFUND_INTENTS = 'legacy:usage:refund:v1';
const usageReceiptId = () => createHash('sha256').update(randomUUID()).digest('hex');

async function commitLegacyUsage(request, reply, count) {
  const id = usageReceiptId();
  const email = request.user.email;
  const window = request.legacyQuotaWindow;
  try {
    if (await chargeLegacyUsage({ id, email, count, window }) !== true) throw new Error('Legacy usage receipt missing');
    request.legacyQuotaWindow = { ...window, usageReceiptId: id };
    return true;
  } catch {
    // No provider was admitted. Undo only the known Redis window and leave
    // an idempotent retry hint in case Mongo committed the charge but lost its reply.
    const recovery = await Promise.allSettled([
      settleBatchRedisQuota(email, id, window, { count }),
      Promise.resolve().then(() => getRedis().zadd(LEGACY_REFUND_INTENTS, Date.now() + 30_000, id)),
    ]);
    if (recovery.some(item => item.status === 'rejected')) request.log?.warn('Unable to confirm legacy usage rollback after a blocked admission');
    reply.status(503).send({ code: 'USAGE_UNAVAILABLE', error: 'Usage could not be recorded. No request was sent to the model.' });
    return false;
  }
}

export async function settleLegacyRefundReceipt(receipt) {
  const outcome = await settleBatchRedisQuota(receipt.account_email, receipt._id, receipt.window, { count: receipt.count });
  await finishLegacyRefund(receipt._id, outcome);
}

/**
 * Fastify preHandler — enforces per-user rate limits (requests/min + requests/day).
 * Admins and owners bypass rate limiting entirely.
 * Per-minute limit: from user.limits.max_requests_per_min (default 60).
 * Per-day limit:    from user.limits.max_requests_per_day (custom override)
 *                   OR getDailyLimit(user.plan) from plans config.
 */
export async function checkUserRateLimit(request, reply) {
  const { email, role } = request.user;
  if (role === 'admin' || role === 'owner') {
    await commitLegacyUsage(request, reply, 1); // privileged calls still have durable usage receipts
    return;
  }

  const redis = getRedis();
  const cached = await getCachedRateLimitData(email, redis) ?? await loadAndCache(email, redis);

  const maxPerMin = cached.max_requests_per_min ?? cached.default_per_min ?? 60;
  const maxPerDay = cached.max_requests_per_day ?? cached.plan_daily_limit ?? getDailyLimit(cached.plan ?? 'free');

  const [minCount, minTtl, dayCount, dayTtl, minuteWindow, dailyWindow] = await redis.eval(
    ATOMIC_RATE_CHECK_LUA, 4, ...rateKeys(email), maxPerMin, maxPerDay, 1, randomUUID());

  if (minCount === -1) {
    reply.status(429).send({
      error:            `Rate limit exceeded: max ${maxPerMin} requests per minute`,
      code:             'RATE_LIMIT_EXCEEDED',
      reset_in_seconds: minTtl,
    });
    return;
  }

  if (dayCount === -1) {
    reply.status(429).send({
      error:            `Daily quota exceeded: max ${maxPerDay} requests per day (${cached.plan ?? 'free'} plan)`,
      code:             'DAILY_LIMIT_EXCEEDED',
      limit:            maxPerDay,
      reset_in_seconds: dayTtl,
    });
    return;
  }

  // Fire 80% quota warning (non-blocking; notifyQuotaWarning self-throttles)
  notifyQuotaWarning(email, { used: dayCount, limit: maxPerDay, resetInSeconds: dayTtl });

  request.legacyQuotaWindow = { minuteWindow, dailyWindow };
  await commitLegacyUsage(request, reply, 1);
}

/**
 * Fastify preHandler — same as checkUserRateLimit but counts each prompt
 * in the batch individually (INCRBY n instead of INCR 1).
 */
export async function checkBatchRateLimit(request, reply, { deferUsage = false } = {}) {
  const { email, role } = request.user;
  const count = request.body?.prompts?.length ?? 1;

  if (role === 'admin' || role === 'owner') {
    if (!deferUsage) await commitLegacyUsage(request, reply, count);
    return;
  }
  const redis = getRedis();
  const cached = await getCachedRateLimitData(email, redis) ?? await loadAndCache(email, redis);

  const maxPerMin = cached.max_requests_per_min ?? cached.default_per_min ?? 60;
  const maxPerDay = cached.max_requests_per_day ?? cached.plan_daily_limit ?? getDailyLimit(cached.plan ?? 'free');

  const [minCount, minTtl, dayCount, dayTtl, minuteWindow, dailyWindow] = await redis.eval(
    ATOMIC_RATE_CHECK_LUA, 4, ...rateKeys(email), maxPerMin, maxPerDay, count, randomUUID());

  if (minCount === -1) {
    reply.status(429).send({
      error:            `Rate limit exceeded: max ${maxPerMin} requests per minute`,
      code:             'RATE_LIMIT_EXCEEDED',
      reset_in_seconds: minTtl,
    });
    return;
  }

  if (dayCount === -1) {
    reply.status(429).send({
      error:            `Daily quota exceeded: max ${maxPerDay} requests per day (${cached.plan ?? 'free'} plan)`,
      code:             'DAILY_LIMIT_EXCEEDED',
      limit:            maxPerDay,
      reset_in_seconds: dayTtl,
    });
    return;
  }

  notifyQuotaWarning(email, { used: dayCount, limit: maxPerDay, resetInSeconds: dayTtl });

  request.legacyQuotaWindow = { minuteWindow, dailyWindow };
  if (!deferUsage) await commitLegacyUsage(request, reply, count);
}

/**
 * Returns the current daily usage count for a user from Redis.
 * Used by the /v1/quota endpoint.
 */
export async function getDailyUsage(email) {
  const redis = getRedis();
  const [count, ttl] = await Promise.all([
    redis.get(`rate:${email}:day`),
    redis.ttl(`rate:${email}:day`),
  ]);
  return {
    used:        Number(count ?? 0),
    reset_in_seconds: count != null && Number.isInteger(ttl) && ttl >= 0 ? ttl : null,
  };
}

/**
 * Call this whenever admin updates a user's limits or plan to bust the
 * cache so the new limits take effect immediately.
 */
export async function invalidateUserLimitsCache(email) {
  await getRedis().del(`user_limits_cache:${email}`);
}

// Never refund a different window or recreate an expired counter.
const CREDIT_BACK_LUA = `
  local function dec(key, marker, tag, count)
    if tag == '' or redis.call('GET', marker) ~= tag then return end
    local ttl = redis.call('PTTL', key)
    if ttl < 0 or ttl ~= redis.call('PTTL', marker) then return end
    local current = tonumber(redis.call('GET', key) or '0')
    if current and current > 0 then
      redis.call('DECRBY', key, math.min(current, count))
    end
  end
  dec(KEYS[1], KEYS[3], ARGV[2], tonumber(ARGV[1]))
  dec(KEYS[2], KEYS[4], ARGV[3], tonumber(ARGV[1]))
  return 1
`;

// A terminal batch job can be delivered more than once. Its receipt marker
// and quota mutations share one Redis script, scoped to the original windows.
const BATCH_CREDIT_LUA = `
  local previous = redis.call('GET', KEYS[5])
  if previous then return previous end
  local function due(counter, marker, tag)
    if tag == '' or redis.call('GET', marker) ~= tag then return 0 end
    local expires = redis.call('PTTL', counter)
    if expires < 0 or expires ~= redis.call('PTTL', marker) then return 0 end
    local count = redis.call('GET', counter)
    if not count or not string.match(count, '^%d+$') or #count > 15 then return 0 end
    return math.min(tonumber(count), tonumber(ARGV[3]))
  end
  local minute = due(KEYS[1], KEYS[3], ARGV[1])
  local day = due(KEYS[2], KEYS[4], ARGV[2])
  local outcome = (minute > 0 or day > 0) and 'credited' or 'window_closed'
  redis.call('SET', KEYS[5], outcome, 'EX', 172800)
  if minute > 0 then redis.call('DECRBY', KEYS[1], minute) end
  if day > 0 then redis.call('DECRBY', KEYS[2], day) end
  return outcome
`;

export async function settleBatchRedisQuota(email, receiptId, window, { redis, count = 1 } = {}) {
  if (!email || typeof receiptId !== 'string' || !/^[a-f0-9]{64}$/.test(receiptId) ||
      !Number.isSafeInteger(count) || count < 1 || count > 100) {
    throw new TypeError('Batch quota settlement requires a durable receipt identity');
  }
  const minute = typeof window?.minuteWindow === 'string' ? window.minuteWindow : '';
  const day = typeof window?.dailyWindow === 'string' ? window.dailyWindow : '';
  if (!minute && !day) return 'not_charged';
  const outcome = await (redis ?? getRedis()).eval(BATCH_CREDIT_LUA, 5, ...rateKeys(email), `batch:credit:${receiptId}`, minute, day, count);
  if (outcome !== 'credited' && outcome !== 'window_closed') throw new Error('Batch Redis settlement not confirmed');
  return outcome;
}

export async function refundQuota(email, count = 1, window, { redisOnly = false } = {}) {
  if (!email || !Number.isSafeInteger(count) || count <= 0) return;
  if (!redisOnly && window?.usageReceiptId) {
    try {
      const receipt = await stageLegacyUsageRefund(window.usageReceiptId, email);
      if (receipt) await settleLegacyRefundReceipt(receipt);
    } catch {
      try { await getRedis().zadd(LEGACY_REFUND_INTENTS, Date.now() + 30_000, window.usageReceiptId); }
      catch { console.warn('[rateLimiter] Legacy refund recovery could not be queued'); }
    }
    return;
  }
  // Privileged requests and jobs queued before receipts cannot prove a Redis charge.
  const minute = typeof window?.minuteWindow === 'string' ? window.minuteWindow : '';
  const day = typeof window?.dailyWindow === 'string' ? window.dailyWindow : '';
  if (!minute && !day) return;
  try {
    await getRedis().eval(CREDIT_BACK_LUA, 4, ...rateKeys(email), count, minute, day);
  } catch {
    // Redis availability must not hide the original execution failure.
  }
}

// ─── helpers ────────────────────────────────────────────────────────────────

async function getCachedRateLimitData(email, redis) {
  const raw = await redis.get(`user_limits_cache:${email}`);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

async function loadAndCache(email, redis) {
  const user = await getUser(email);
  const plan = user?.plan ?? 'free';
  // Fetch both global defaults from Redis so they're baked into the per-user cache.
  // This means changes to global settings take effect within the 5-minute cache window,
  // and bustAllUserCaches() makes them instant.
  const [defaultPerMin, planDailyLimit] = await Promise.all([
    getDefaultPerMin(),
    getPlanDailyLimit(plan),
  ]);
  const data = {
    max_requests_per_min: user?.limits?.max_requests_per_min ?? null,
    max_requests_per_day: user?.limits?.max_requests_per_day ?? null, // null = use plan default
    plan,
    default_per_min:   defaultPerMin,
    plan_daily_limit:  planDailyLimit,
  };
  redis.set(`user_limits_cache:${email}`, JSON.stringify(data), 'EX', LIMITS_CACHE_TTL_S)
    .catch(() => {});
  return data;
}
