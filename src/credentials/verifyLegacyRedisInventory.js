import { createHash } from 'node:crypto';
import { isValidLegacyCredentialRow, preflightLegacyCredentials } from './legacyMigrationPreflight.js';

const ACTIVE_LIST = 'gemini_keys';
const COOLDOWN_SET = 'gemini_keys_cooldown';
const REVERSE_MAP = 'gemini_key_reverse';
const DISABLED_SCORE = 253402300799000;
const MAX_RECORDS = 10_000;

const SNAPSHOT = `
  local activeCount = redis.call('LLEN', KEYS[1])
  local cooldownCount = redis.call('ZCARD', KEYS[2])
  local aliasCount = redis.call('HLEN', KEYS[3])
  local limit = tonumber(ARGV[1])
  if activeCount > limit or cooldownCount > limit or aliasCount > limit then
    return {1, activeCount, cooldownCount, aliasCount}
  end
  local active = redis.call('LRANGE', KEYS[1], 0, -1)
  local cooldown = redis.call('ZRANGE', KEYS[2], 0, -1, 'WITHSCORES')
  local aliases = redis.call('HGETALL', KEYS[3])
  local oversized = 0
  for _, key in ipairs(active) do
    if #key > 512 then oversized = oversized + 1 end
  end
  for i = 1, #cooldown, 2 do
    if #cooldown[i] > 512 then oversized = oversized + 1 end
  end
  for i = 1, #aliases, 2 do
    if #aliases[i] > 64 or #aliases[i + 1] > 512 then oversized = oversized + 1 end
  end
  if oversized > 0 then
    return {2, activeCount, cooldownCount, aliasCount, oversized}
  end
  local time = redis.call('TIME')
  local capturedAt = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
  return {0, activeCount, cooldownCount, aliasCount, 0, capturedAt, active, cooldown, aliases}
`;

function legacyAlias(key) {
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 6);
  return key.slice(0, 4) + '\u2026' + digest + '\u2026' + key.slice(-4);
}

async function readSnapshot(redis, limit) {
  try {
    const [status, active, cooldown, aliases, invalid = 0, capturedAt, activeRows, cooldownRows, aliasRows] =
      await redis.eval_ro(SNAPSHOT, 3, ACTIVE_LIST, COOLDOWN_SET, REVERSE_MAP, limit);
    if (![status, active, cooldown, aliases, invalid].every(count => Number.isSafeInteger(count) && count >= 0)) {
      throw new Error('Invalid Redis inventory counts');
    }
    if ((status === 1 && Math.max(active, cooldown, aliases) <= limit) ||
        (status === 2 && invalid === 0) ||
        (status === 0 && (!Number.isSafeInteger(capturedAt) || !Array.isArray(activeRows) ||
          activeRows.length !== active || !Array.isArray(cooldownRows) || cooldownRows.length !== 2 * cooldown ||
          !Array.isArray(aliasRows) || aliasRows.length !== 2 * aliases)) ||
        ![0, 1, 2].includes(status)) {
      throw new Error('Invalid Redis inventory snapshot');
    }
    return {
      report: { active, cooldown, aliases, invalid, limitExceeded: status === 1 },
      capturedAt, activeRows, cooldownRows, aliasRows,
    };
  } catch {
    const error = new Error('Could not read legacy Redis credential inventory');
    error.code = 'CREDENTIAL_REDIS_INVENTORY_READ_FAILED';
    throw error;
  }
}

function validRedisKey(key) {
  return isValidLegacyCredentialRow({ key, status: 'active' });
}

function checkMembership(report, rows, snapshot) {
  const membership = new Map();
  const add = (key, state, score) => {
    if (!validRedisKey(key)) {
      report.redis.invalid++;
      return;
    }
    const seen = membership.get(key);
    if (seen) {
      seen.count++;
      report.duplicates++;
    } else {
      membership.set(key, { state, score, count: 1 });
    }
  };

  for (const key of snapshot.activeRows) add(key, 'active');
  for (let index = 0; index < snapshot.cooldownRows.length; index += 2) {
    const [key, raw] = [snapshot.cooldownRows[index], snapshot.cooldownRows[index + 1]];
    const score = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(score) || score > DISABLED_SCORE) {
      report.redis.invalid++;
      continue;
    }
    add(key, score === DISABLED_SCORE ? 'disabled' : 'cooldown', score);
  }

  for (const key of membership.keys()) {
    if (!rows.has(key)) report.extra++;
  }
  for (const [key, expected] of rows) {
    const actual = membership.get(key);
    if (!actual) report.missing++;
    else if (actual.count === 1 && (actual.state !== expected.status ||
             (expected.status === 'cooldown' && actual.score !== expected.cooldownUntil))) report.stateDrift++;
    if (expected.status === 'cooldown' && expected.cooldownUntil <= snapshot.capturedAt) report.expiredCooldowns++;
  }
}

function checkAliases(report, rows, aliasRows) {
  const expected = new Map();
  const actual = new Map();
  for (const key of rows.keys()) {
    const alias = legacyAlias(key);
    if (expected.has(alias)) report.aliasCollisions++;
    else expected.set(alias, key);
  }
  for (let index = 0; index < aliasRows.length; index += 2) {
    const alias = aliasRows[index];
    const key = aliasRows[index + 1];
    if (typeof alias !== 'string' || !validRedisKey(key) || actual.has(alias)) {
      report.redis.invalid++;
      continue;
    }
    actual.set(alias, key);
  }
  for (const alias of new Set([...expected.keys(), ...actual.keys()])) {
    if (expected.get(alias) !== actual.get(alias)) report.aliasDrift++;
  }
}

/**
 * Compare a validated Mongo snapshot against one Redis 7 instance. Redis is
 * read atomically via EVAL_RO, but callers must quiesce legacy writers across
 * both stores before auditing. An expired Mongo cooldown requires review.
 * Membership counts exclude the reverse hash. Alias drift counts differing
 * alias slots across the two stores. Only aggregate values are returned.
 */
export async function verifyLegacyRedisInventory(records, redis, { maxRecords = MAX_RECORDS } = {}) {
  if (!Number.isSafeInteger(maxRecords) || maxRecords < 1 || maxRecords > MAX_RECORDS) {
    throw new RangeError('Redis inventory limit must be an integer from 1 to 10000');
  }
  const rows = new Map();
  async function* capture() {
    for await (const row of records) {
      if (isValidLegacyCredentialRow(row)) {
        rows.set(row.key, { status: row.status, cooldownUntil: row.cooldown_until?.getTime() });
      }
      yield row;
    }
  }

  const mongo = await preflightLegacyCredentials(capture(), { maxRecords });
  const report = {
    status: 'blocked', mongo, redis: null, missing: 0, extra: 0, duplicates: 0,
    stateDrift: 0, expiredCooldowns: 0, aliasDrift: 0, aliasCollisions: 0,
  };
  if (mongo.status !== 'ready') return report;

  const snapshot = await readSnapshot(redis, maxRecords);
  report.redis = snapshot.report;
  if (report.redis.limitExceeded || report.redis.invalid) return report;

  checkMembership(report, rows, snapshot);
  checkAliases(report, rows, snapshot.aliasRows);
  if (!(report.missing || report.extra || report.duplicates || report.stateDrift ||
        report.expiredCooldowns || report.aliasDrift || report.aliasCollisions || report.redis.invalid)) {
    report.status = 'ready';
  }
  return report;
}
