import { randomUUID } from 'node:crypto';
import { getRedis } from './client.js';
import { runScript } from './scripts.js';
import { SHARED_HOUR_MS, sharedAccountHour, sharedAccountQuotaKey } from '../gateway/sharedAccountQuota.js';
import { OWNER_UNLIMITED_RESERVATION } from '../gateway/ownerProductEntitlement.js';

const REDIS_TIME_MS = `
  local time = redis.call('TIME')
  local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
`;

// Quota counters share a fixed window. With the Redis server clock, each
// concurrency lease expires independently of other reservations in the scope.
export const RESERVE_GATEWAY_QUOTA_LUA = `
  if redis.call('EXISTS', KEYS[3]) == 1 then return {0, 'replayed'} end

  local requestUnits, tokenUnits, concurrencyUnits = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
  local requestLimit, tokenLimit, concurrencyLimit = tonumber(ARGV[4]), tonumber(ARGV[5]), tonumber(ARGV[6])
  local quotaTtl, leaseTtl = tonumber(ARGV[7]), tonumber(ARGV[8])
  local requestCount, tokenCount = 0, 0
  local quota = redis.call('GET', KEYS[1])
  if quota then
    local requests, tokens = string.match(quota, '^(%d+),(%d+)$')
    requestCount, tokenCount = tonumber(requests), tonumber(tokens)
    if not requestCount or not tokenCount
        or requestCount > 9007199254740991 or tokenCount > 9007199254740991 then
      return redis.error_reply('Invalid gateway quota counters')
    end
  end

  ${REDIS_TIME_MS}
  local mode = ARGV[#ARGV]
  local countShared = mode == 'shadow' or mode == 'enforce'
  local sharedKey, sharedRequests, sharedTokens, hour, hourEnd
  if countShared then
    sharedKey = KEYS[#KEYS]
    sharedRequests, sharedTokens = 0, 0
    hour = math.floor(now / ${SHARED_HOUR_MS})
    -- The durable journal must describe the same hour Redis charges.
    if tonumber(ARGV[#ARGV - 3]) ~= hour then return {0, 'hour_changed', hour} end
    hourEnd = (hour + 1) * ${SHARED_HOUR_MS}
    local prior = redis.call('GET', sharedKey)
    if prior then
      local bucket, requests, tokens = string.match(prior, '^(%d+),(%d+),(%d+)$')
      if not bucket then return redis.error_reply('Invalid shared account quota counters') end
      if tonumber(bucket) == hour then
        sharedRequests, sharedTokens = tonumber(requests), tonumber(tokens)
      end
    end
  end

  -- Zero disables the matching cap. Shadow mode still enforces the original caps.
  if mode == 'enforce' then
    local requests, tokens = tonumber(ARGV[#ARGV - 2]), tonumber(ARGV[#ARGV - 1])
    if requests ~= 0 and sharedRequests > requests - requestUnits then return {0, 'requests'} end
    if tokens ~= 0 and sharedTokens > tokens - tokenUnits then return {0, 'tokens'} end
  else
    if requestLimit ~= 0 and requestCount > requestLimit - requestUnits then return {0, 'requests'} end
    if tokenLimit ~= 0 and tokenCount > tokenLimit - tokenUnits then return {0, 'tokens'} end
  end
  local activeScores = '(' .. string.format('%.0f', now)
  local available = concurrencyLimit - concurrencyUnits
  if available < 0 or redis.call('ZCOUNT', KEYS[2], activeScores, '+inf') > available then
    return {0, 'concurrent'}
  end
  for _, member in ipairs(redis.call('ZRANGEBYSCORE', KEYS[2], activeScores, '+inf')) do
    local units = tonumber(string.match(member, '^[^:]+:(%d+)$'))
    if not units or units < 1 or units > 9007199254740991 then
      return redis.error_reply('Invalid gateway lease units')
    end
    if units > available then return {0, 'concurrent'} end
    available = available - units
  end

  if requestCount > 9007199254740991 - requestUnits or tokenCount > 9007199254740991 - tokenUnits then
    return redis.error_reply('Gateway quota counter overflow')
  end
  if countShared then
    local requests, tokens = sharedRequests + requestUnits, sharedTokens + tokenUnits
    if requests > 9007199254740991 or tokens > 9007199254740991 then
      return redis.error_reply('Shared account quota overflow')
    end
    redis.call('SET', sharedKey, string.format('%.0f,%.0f,%.0f', hour, requests, tokens),
      'PXAT', string.format('%.0f', hourEnd))
  end
  local nextQuota = string.format('%.0f,%.0f', requestCount + requestUnits, tokenCount + tokenUnits)
  if redis.call('PTTL', KEYS[1]) >= 0 then
    redis.call('SET', KEYS[1], nextQuota, 'KEEPTTL')
  else
    redis.call('SET', KEYS[1], nextQuota, 'EX', quotaTtl)
  end

  local member = ARGV[9] .. ':' .. ARGV[3]
  local expiresAt = string.format('%.0f', now + leaseTtl * 1000)
  redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
  redis.call('ZADD', KEYS[2], expiresAt, member)
  local latestLease = redis.call('ZREVRANGE', KEYS[2], 0, 0, 'WITHSCORES')
  redis.call('PEXPIREAT', KEYS[2], latestLease[2])
  redis.call('SET', KEYS[3], member, 'EX', math.max(quotaTtl, leaseTtl))
  return {1, 'reserved'}
`;

// Only used once recovery is enabled. A Redis instance without the ready key
// is new, flushed or failed over, so its counters cannot be trusted yet.
const READY_KEY = 'gateway:ready:v2';
// Restored expiries add this margin. The journal stamps times on the app clock
// before Redis starts its own window, so restoring exactly could end early.
const RECOVERY_MARGIN_MS = 5000;
// The ready key is checked at most this often. The reserve script checks it again on every call,
// so a lost ready key is still caught: the script answers 'recovering' and the next round rebuilds.
const READY_RECHECK_MS = 5000;
const GUARDED_RESERVE_LUA = `
  if redis.call('EXISTS', KEYS[4]) == 0 then return {0, 'recovering'} end
  ${RESERVE_GATEWAY_QUOTA_LUA}
`;

// KEYS: ready, quota, leases, then one replay marker per entry.
// ARGV: quota value, quota PTTL ms (0 for none), entry count, then per entry:
// marker value, marker PTTL ms, lease expiry score or ''.
const RESTORE_SCOPE_LUA = `
  if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
  if tonumber(ARGV[2]) > 0 then redis.call('SET', KEYS[2], ARGV[1], 'PX', ARGV[2]) end
  local latest = 0
  for i = 1, tonumber(ARGV[3]) do
    local base = 4 + (i - 1) * 3
    redis.call('SET', KEYS[3 + i], ARGV[base], 'PX', ARGV[base + 1])
    if ARGV[base + 2] ~= '' then
      redis.call('ZADD', KEYS[3], ARGV[base + 2], ARGV[base])
      latest = math.max(latest, tonumber(ARGV[base + 2]))
    end
  end
  if latest > 0 then redis.call('PEXPIREAT', KEYS[3], string.format('%.0f', latest)) end
  return 1
`;

const FIND_LIVE_LEASE_LUA = `
  local member = redis.call('GET', KEYS[2])
  if not member or string.match(member, '^([^:]+):') ~= ARGV[1] then return 0 end
  local expiresAt = tonumber(redis.call('ZSCORE', KEYS[1], member))
  ${REDIS_TIME_MS}
  if not expiresAt or expiresAt <= now then return 0 end
`;

const REMAINING_LEASE_LUA = `
  ${FIND_LIVE_LEASE_LUA}
  return expiresAt - now
`;

export const FINALIZE_GATEWAY_RESERVATION_LUA = `
  ${FIND_LIVE_LEASE_LUA}
  return redis.call('ZREM', KEYS[1], member)
`;

function requireString(value, name, maxLength) {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw new TypeError(`${name} is required`);
  }
  return value;
}

function requirePositiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${name} must be a positive integer`);
  return value;
}

function scopeSegment(value, name, maxLength) {
  return encodeURIComponent(requireString(value, name, maxLength));
}

export function keysFor({ accountEmail, installationId, product, reservationId }) {
  const scope = [
    encodeURIComponent(requireString(accountEmail, 'accountEmail', 320).toLowerCase()),
    scopeSegment(installationId, 'installationId', 200),
    scopeSegment(product, 'product', 100),
  ].join(':');
  const id = scopeSegment(reservationId, 'reservationId', 200);
  return {
    quota: `gateway:quota:v2:${scope}`,
    concurrent: `gateway:leases:v2:${scope}`,
    reservation: `gateway:reservation:v2:${scope}:${id}`,
    ready: READY_KEY,
  };
}

function validateTtl(value, name) {
  requirePositiveInteger(value, name);
  // Keep expiry arithmetic exact across JS, Redis Lua and Redis expiry commands.
  if (value > 2_147_483_647) throw new TypeError(`${name} is too large`);
}

export function validateGatewayReservation({ limits, units, quotaTtlSeconds, leaseTtlSeconds, [OWNER_UNLIMITED_RESERVATION]: unlimited }, { configuredApiLimits = false } = {}) {
  const ownerUnlimited = unlimited === true && limits?.requests === 0 && limits?.tokens === 0;
  for (const field of ['requests', 'tokens', 'concurrent']) {
    // Developer API already supports individually disabled caps from trusted
    // system settings. Its fast route is distinct from native owner entitlement.
    const configuredZero = configuredApiLimits && field !== 'concurrent' && limits?.[field] === 0;
    if (!configuredZero && (!ownerUnlimited || field === 'concurrent')) requirePositiveInteger(limits?.[field], `limits.${field}`);
    requirePositiveInteger(units?.[field], `units.${field}`);
  }
  validateTtl(quotaTtlSeconds, 'quotaTtlSeconds');
  validateTtl(leaseTtlSeconds, 'leaseTtlSeconds');
}

/**
 * Atomically reserves request, estimated-token, and concurrency capacity for
 * one gateway admission. No policy values are supplied here; callers must pass
 * a previously approved profile. Only a fresh reservation returns a lease
 * token and allows dispatch. Redis remembers idempotency for the longer
 * requested TTL. The durable admission owns replay protection beyond that.
 */
export async function reserveGatewayQuota(input) {
  validateGatewayReservation(input);
  if (recovery) return reserveWithRecovery(input);
  const keys = keysFor(input);
  const leaseToken = randomUUID();
  const names = [keys.quota, keys.concurrent, keys.reservation];
  let result = await evalReserve(RESERVE_GATEWAY_QUOTA_LUA, names, input, leaseToken);
  if (result[1] === 'hour_changed') {
    result = await evalReserve(RESERVE_GATEWAY_QUOTA_LUA, names, { ...input, sharedQuotaBucket: result[2] }, leaseToken);
  }
  const [allowed, reason] = result;
  if (allowed === 1 && reason === 'reserved') return { allowed: true, reason, leaseToken };
  return { allowed: false, reason };
}

export function sharedQuotaScriptArgs({ accountEmail, sharedAccountQuota, sharedQuotaBucket = sharedAccountHour() }) {
  if (!sharedAccountQuota) return { keys: [], args: [] };
  const { mode, requests, tokens } = sharedAccountQuota;
  if ((mode !== 'shadow' && mode !== 'enforce') ||
      !Number.isSafeInteger(requests) || requests < 0 || !Number.isSafeInteger(tokens) || tokens < 0 ||
      !Number.isSafeInteger(sharedQuotaBucket) || sharedQuotaBucket < 0) {
    throw new TypeError('Invalid shared account quota');
  }
  return { keys: [sharedAccountQuotaKey(accountEmail)], args: [sharedQuotaBucket, requests, tokens, mode] };
}

function evalReserve(script, keyNames, input, leaseToken) {
  const { limits, units, quotaTtlSeconds, leaseTtlSeconds } = input;
  const shared = sharedQuotaScriptArgs(input);
  return runScript(
    getRedis(),
    script,
    keyNames.length + shared.keys.length,
    ...keyNames,
    ...shared.keys,
    units.requests,
    units.tokens,
    units.concurrent,
    limits.requests,
    limits.tokens,
    limits.concurrent,
    quotaTtlSeconds,
    leaseTtlSeconds,
    leaseToken,
    ...shared.args,
  );
}

let recovery;

/**
 * Turns on failover-safe quota. Every reservation is journaled durably first,
 * and a Redis instance that lacks the ready key refuses reservations until its
 * counters, leases and replay markers are rebuilt from that journal. Recovery
 * can only over-count: unfinished or unconfirmed reservations stay counted.
 * The journal needs record, discard, release and listActive.
 * A process that sees a different Redis client than the one it last recovered
 * (failover or failback) clears that instance's ready key and rebuilds it, since
 * a returning instance can hold an old ready key with stale counters.
 * Returns a function that turns it off again.
 */
export function enableGatewayQuotaRecovery(journal) {
  const state = { journal, inflight: undefined };
  recovery = state;
  return () => { if (recovery === state) recovery = undefined; };
}

function recoverOnce(redis, force) {
  const state = recovery;
  state.inflight ??= (async () => {
    if (force) await redis.del(READY_KEY);
    await recoverQuotaState(state.journal, redis);
    state.verifiedClient = redis;
  })().finally(() => { state.inflight = undefined; });
  return state.inflight;
}

export function isGatewayQuotaRecoveryEnabled() {
  return recovery !== undefined;
}

export async function journalFastSharedReservation(scope, leaseToken) {
  if (!scope.sharedAccountQuota || !recovery) return undefined;
  const { journal } = recovery;
  const id = keysFor(scope).reservation;
  const attempt = randomUUID();
  await journal.record({ ...scope, id, attempt, leaseToken, sharedAccountQuota: true });
  return { discard: () => journal.discard(id, attempt) };
}

export async function releaseFastSharedReservation(scope) {
  if (scope.sharedAccountQuota && recovery) await recovery.journal.release(keysFor(scope).reservation);
}

/**
 * For callers that run their own reserve script (the fast path). Rebuilds a Redis
 * client that was not verified yet (failover or failback), and with force also a
 * client whose ready key is gone. Costs no Redis call when nothing changed.
 */
export async function ensureGatewayQuotaReady({ force = false } = {}) {
  if (!recovery) return;
  const redis = getRedis();
  if (recovery.verifiedClient !== redis) return recoverOnce(redis, true);
  if (force && await redis.exists(READY_KEY) === 0 && recovery) return recoverOnce(redis, false);
}

async function reserveWithRecovery(input) {
  const state = recovery;
  const { journal } = state;
  const keys = keysFor(input);
  const entry = {
    id: keys.reservation,
    accountEmail: input.accountEmail,
    installationId: input.installationId,
    product: input.product,
    reservationId: input.reservationId,
    units: input.units,
    ...(input.sharedAccountQuota && { sharedAccountQuota: true }),
    quotaTtlSeconds: input.quotaTtlSeconds,
    leaseTtlSeconds: input.leaseTtlSeconds,
  };
  const attempt = randomUUID();
  let bucket = input.sharedAccountQuota ? sharedAccountHour() : undefined;
  let lastReason = 'recovering';
  for (let round = 0; round < (input.sharedAccountQuota ? 3 : 2); round++) {
    const redis = getRedis();
    const changed = recovery.verifiedClient !== redis;
    if (changed || Date.now() - (state.readyCheckedAt ?? 0) >= READY_RECHECK_MS) {
      if (changed || await redis.exists(keys.ready) === 0) await recoverOnce(redis, changed);
      state.readyCheckedAt = Date.now();
    }
    const leaseToken = randomUUID();
    const inserted = await journal.record({ ...entry, attempt, leaseToken, ...(bucket !== undefined && { sharedQuotaBucket: bucket }) });
    if (!inserted) return { allowed: false, reason: 'replayed' };
    const [allowed, reason, serverBucket] = await evalReserve(
      GUARDED_RESERVE_LUA, [keys.quota, keys.concurrent, keys.reservation, keys.ready],
      { ...input, sharedQuotaBucket: bucket }, leaseToken,
    );
    lastReason = reason;
    if (reason === 'hour_changed') {
      await journal.discard(entry.id, attempt);
      bucket = serverBucket;
      continue;
    }
    if (reason === 'recovering') {
      state.readyCheckedAt = 0;
      await journal.discard(entry.id, attempt).catch(() => {});
      continue;
    }
    if (allowed === 1 && reason === 'reserved') {
      return { allowed: true, reason, leaseToken };
    }
    // A replay already owns its journal entry. Any other denial counted nothing.
    if (reason !== 'replayed') await journal.discard(entry.id, attempt).catch(() => {});
    return { allowed: false, reason };
  }
  return { allowed: false, reason: lastReason };
}

async function recoverQuotaState({ listActive }, redis) {
  try {
    const [, policy] = await redis.config('GET', 'maxmemory-policy');
    if (policy && policy !== 'noeviction') {
      console.warn(`[GatewayQuota] Redis maxmemory-policy is "${policy}"; use noeviction so quota keys are never evicted`);
    }
  } catch { /* CONFIG can be disabled on managed Redis. */ }
  const now = Date.now();
  const active = await listActive(new Date(now));
  const scopes = new Map();
  const sharedScopes = new Map();
  const hasSharedQuota = active.some(entry => entry.shared_account_quota === true);
  const [redisSeconds] = hasSharedQuota ? await redis.time() : [];
  const hour = hasSharedQuota ? sharedAccountHour(Number(redisSeconds) * 1000) : 0;
  const end = (hour + 1) * SHARED_HOUR_MS;
  for (const entry of active) {
    const keys = keysFor({
      accountEmail: entry.account_email,
      installationId: entry.installation_id,
      product: entry.product,
      reservationId: entry.reservation_id,
    });
    const scope = scopes.get(keys.quota) ?? { keys, entries: [] };
    scope.entries.push({ entry, marker: keys.reservation });
    scopes.set(keys.quota, scope);
    if (entry.shared_account_quota === true &&
        (entry.shared_account_bucket ?? sharedAccountHour(entry.reserved_at.getTime())) === hour) {
      const key = sharedAccountQuotaKey(entry.account_email);
      const count = sharedScopes.get(key) ?? { requests: 0, tokens: 0 };
      count.requests += entry.units.requests;
      count.tokens += entry.units.tokens;
      sharedScopes.set(key, count);
    }
  }

  for (const { keys, entries } of scopes.values()) {
    // The earliest live entry opens the window. Including later entries from a
    // window that has really ended can only make the quota stricter.
    const counted = entries.filter(({ entry }) => entry.quota_expires_at.getTime() > now);
    let quota = '';
    let quotaPttl = 0;
    if (counted.length > 0) {
      const first = counted.reduce((a, b) => (b.entry.reserved_at < a.entry.reserved_at ? b : a)).entry;
      const requests = counted.reduce((sum, { entry }) => sum + entry.units.requests, 0);
      const tokens = counted.reduce((sum, { entry }) => sum + entry.units.tokens, 0);
      quota = `${requests},${tokens}`;
      quotaPttl = Math.max(1, first.quota_expires_at.getTime() - now) + RECOVERY_MARGIN_MS;
    }
    const argv = [quota, String(quotaPttl), String(entries.length)];
    for (const { entry } of entries) {
      const member = `${entry.lease_token ?? randomUUID()}:${entry.units.concurrent}`;
      const leaseLive = !entry.released_at && entry.lease_expires_at.getTime() > now;
      argv.push(
        member,
        String(Math.max(1, entry.retain_until.getTime() - now) + RECOVERY_MARGIN_MS),
        leaseLive ? String(entry.lease_expires_at.getTime() + RECOVERY_MARGIN_MS) : '',
      );
    }
    await runScript(
      redis, RESTORE_SCOPE_LUA, 3 + entries.length, keys.ready, keys.quota, keys.concurrent,
      ...entries.map(({ marker }) => marker), ...argv,
    );
  }
  for (const [key, count] of sharedScopes) {
    // A returning Redis may know about admissions that were not yet persisted.
    // Preserve the higher count for this hour. Recovery trades possible overcount
    // for keeping enforcement safe while a Redis instance is unavailable.
    await runScript(redis, RESTORE_SHARED_ACCOUNT_QUOTA_LUA, 2, READY_KEY, key,
      hour, count.requests, count.tokens, end);
  }
  await redis.set(READY_KEY, '1', 'NX');
}

const RESTORE_SHARED_ACCOUNT_QUOTA_LUA = `
  if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
  local hour, requests, tokens = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
  ${REDIS_TIME_MS}
  if math.floor(now / ${SHARED_HOUR_MS}) ~= hour then return 0 end
  local value = redis.call('GET', KEYS[2])
  if value then
    local priorHour, priorRequests, priorTokens = string.match(value, '^(%d+),(%d+),(%d+)$')
    if tonumber(priorHour) == hour then
      requests = math.max(requests, tonumber(priorRequests))
      tokens = math.max(tokens, tonumber(priorTokens))
    end
  end
  return redis.call('SET', KEYS[2], string.format('%.0f,%.0f,%.0f', hour, requests, tokens), 'PXAT', ARGV[4])
`;

function runLeaseScript(script, input) {
  const keys = keysFor(input);
  const leaseToken = requireString(input.leaseToken, 'leaseToken', 36);
  return runScript(
    getRedis(),
    script,
    2,
    keys.concurrent,
    keys.reservation,
    leaseToken,
  );
}

/**
 * Releases the exact live lease identified by the token from reserve. Request
 * and token quota and the replay marker stay in place until their expiry.
 */
export async function finalizeGatewayReservation(input) {
  const released = await runLeaseScript(FINALIZE_GATEWAY_RESERVATION_LUA, input) === 1;
  // If this write is lost, a later recovery just holds the lease until it expires.
  if (recovery) await recovery.journal.release(keysFor(input).reservation).catch(() => {});
  return released;
}

/**
 * Reads the exact lease's remaining time on the Redis clock. Subtract the
 * round-trip time so a caller can bound its provider deadline conservatively.
 */
export async function getGatewayReservationRemainingMs(input) {
  const started = performance.now();
  const remaining = await runLeaseScript(REMAINING_LEASE_LUA, input);
  if (!Number.isSafeInteger(remaining) || remaining < 0) {
    throw new Error('Invalid gateway lease lifetime');
  }
  return Math.max(0, remaining - Math.ceil(performance.now() - started));
}
