import os from 'os';
import { createHash, randomUUID } from 'crypto';
import { getActiveRedisUrl, getRedis } from '../redis/client.js';
import { getDb } from '../db/client.js';
import { listAllModels } from '../redis/modelHealth.js';
import { getAllKeyStats } from '../redis/keyPool.js';
import { KEY_STATS_HASH, KEY_POOL_ENCRYPTED } from '../redis/keyPoolNames.js';

const SNAPSHOT_COLLECTION = 'daily_snapshots';
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const MAJORITY = { w: 'majority' };

function rotationStoreId(rawUrl) {
  const url = new URL(rawUrl);
  return createHash('sha256').update(JSON.stringify([url.protocol, url.hostname, url.port || '6379', url.pathname || '/0'])).digest('hex');
}

const ROTATE_LOCKED = `
  -- daily-rotation: rename with lease
  if redis.call('GET', KEYS[1]) ~= ARGV[1] then return -1 end
  if redis.call('EXISTS', KEYS[2]) == 0 then return 0 end
  return redis.call('RENAMENX', KEYS[2], KEYS[3])
`;
const UNLINK_LOCKED = `
  -- daily-rotation: unlink with lease
  if redis.call('GET', KEYS[1]) ~= ARGV[1] then return -1 end
  return redis.call('UNLINK', unpack(KEYS, 2))
`;

function rotationError(code) {
  return Object.assign(new Error('Daily rotation ownership could not be confirmed'), { code });
}

// Stable per-process identifier for the leader lock (FIX-3)
const INSTANCE_ID = `${os.hostname()}:${process.pid}`;

/**
 * Get yesterday's date string in IST (Asia/Kolkata), e.g. "2026-04-19"
 */
function yesterdayIST() {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

/**
 * Get today's date string in IST (Asia/Kolkata), e.g. "2026-04-20"
 */
function todayIST() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

/**
 * Calendar-day boundaries for "yesterday" in IST, returned as UTC Date objects.
 * Used to scope daily-summary aggregations to a true 24h IST window
 * (avoids the rolling-window double-counting bug — FIX-3).
 */
export function getYesterdayBoundsIST() {
  const nowIst = new Date(Date.now() + IST_OFFSET_MS);
  const yIst = new Date(nowIst);
  yIst.setUTCDate(yIst.getUTCDate() - 1);
  yIst.setUTCHours(0, 0, 0, 0);
  const startUtc = new Date(yIst.getTime() - IST_OFFSET_MS);
  const endUtc = new Date(startUtc.getTime() + 86400 * 1000);
  return { startUtc, endUtc };
}

/**
 * Atomically rotate `rate:*:day` keys into a frozen snapshot namespace
 * `rate:<id>:day:rotating:<dateStamp>` so that in-flight requests writing to
 * `rate:<id>:day` create brand-new keys (tomorrow's counters) while the
 * snapshot reads from the rotated set. Returns the list of renamed keys.
 *
 * RENAME / RENAMENX on a single key are atomic in Redis. We use RENAMENX
 * defensively to avoid clobbering any leftover rotated key from a failed
 * previous run. Retries include those frozen counters in the snapshot.
 */
async function rotateRateKeys(dateStamp, redis, assertActive, rename) {
  const renamed = [];
  let cursor = '0';
  do {
    assertActive();
    const res = await redis.scan(cursor, 'MATCH', 'rate:*:day', 'COUNT', 200);
    assertActive();
    const [nextCursor, keys] = res;
    cursor = nextCursor;
    for (const k of keys) {
      // Skip any already-rotated keys we accidentally matched
      if (k.includes(':rotating:')) continue;
      const target = `${k}:rotating:${dateStamp}`;
      assertActive();
      if (await rename(k, target)) renamed.push(target);
    }
  } while (cursor !== '0');
  return renamed;
}

/**
 * Find counters already frozen for this date after an interrupted rotation.
 */
async function listRotatedKeys(dateStamp, redis, assertActive) {
  let cursor = '0';
  const found = [];
  do {
    assertActive();
    const [nextCursor, keys] = await redis.scan(
      cursor, 'MATCH', `rate:*:day:rotating:${dateStamp}`, 'COUNT', 200,
    );
    assertActive();
    cursor = nextCursor;
    found.push(...keys);
  } while (cursor !== '0');
  return found;
}

/**
 * Save yesterday's volatile Redis data to MongoDB, then clear it.
 * Called at 12:00 AM IST — snapshots the previous day's data and resets Redis.
 * Stats are also persisted in real-time to MongoDB (api_keys collection),
 * so this snapshot is for historical aggregation / dashboards.
 *
 * @param {string[]} [renamedKeys] Optional list of rotated rate keys
 *   (from rotateRateKeys) to read from. When omitted, falls back to
 *   scanning the live `rate:*:day` namespace (legacy behavior).
 */
export async function saveSnapshotToMongo(renamedKeys, {
  redis = getRedis(), date = yesterdayIST(), bounds = getYesterdayBoundsIST(), assertActive = () => {}, fence = null,
  assertOwned = async () => {},
} = {}) {
  const db = await getDb();

  // 1. Snapshot model health stats
  assertActive();
  const modelHealth = await listAllModels(redis);

  // 2. Snapshot per-key stats
  assertActive();
  const keyStats = await getAllKeyStats(redis);

  // 3. Snapshot rate limit counters
  assertActive();
  const rateLimits = {};

  // Helper: extract email/identifier from a rate key.
  const extractId = (k) => {
    const rotIdx = k.indexOf(':day:rotating:');
    const end = rotIdx === -1 ? k.length - 4 : rotIdx;
    return k.slice(5, end);
  };

  const readKeys = async (keys) => {
    if (!keys.length) return;
    const pipeline = redis.pipeline();
    for (const k of keys) pipeline.get(k);
    const results = await pipeline.exec();
    keys.forEach((k, i) => {
      if (results[i][0]) throw results[i][0];
      const id = extractId(k);
      const count = parseInt(results[i][1] || '0', 10);
      if (count > 0) rateLimits[id] = count;
    });
  };

  if (Array.isArray(renamedKeys)) {
    await readKeys(renamedKeys);
  } else {
    let cursor = '0';
    do {
      const [nextCursor, keys] = await redis.scan(cursor, 'MATCH', 'rate:*:day', 'COUNT', 200);
      cursor = nextCursor;
      await readKeys(keys);
    } while (cursor !== '0');
  }

  // 4. Snapshot meta counts from Mongo (FIX-4)
  const { startUtc, endUtc } = bounds;
  const usersJoined = await db.collection('users').countDocuments({ created_at: { $gte: startUtc, $lt: endUtc } });
  const planChanges = await db.collection('audit_log').countDocuments({
    action: { $in: ['change_plan', 'bulk_set_plan'] },
    created_at: { $gte: startUtc, $lt: endUtc }
  });

  // 5. Upsert snapshot document
  assertActive();
  await assertOwned();
  const write = await db.collection(SNAPSHOT_COLLECTION).updateOne(
    { _id: date, ...fence },
    {
      $set: {
        ...(fence && { rotation_state: 'snapshot_saved' }),
        date,
        model_health: modelHealth,
        key_stats: keyStats,
        daily_usage: rateLimits,
        users_joined: usersJoined,
        plan_changes: planChanges,
        snapshot_at: new Date(),
      },
    },
    fence ? { writeConcern: MAJORITY, timeoutMS: 5_000 } : { upsert: true },
  );
  if (fence && (!write.acknowledged || write.matchedCount !== 1)) throw rotationError('ROTATION_FENCE_LOST');

  console.info(`[DailySnapshot] Saved snapshot for ${date}`);
  return { date, models: modelHealth.length, keys: Object.keys(keyStats).length, users: Object.keys(rateLimits).length, usersJoined, planChanges };
}

/**
 * Clear volatile Redis data, preserving:
 *  - API keys: gemini_keys, gemini_keys_cooldown
 *  - Config: system:config, model:config
 *  - Sessions: sessions:v2:*
 *
 * Clears:
 *  - model_health:* (model health counters)
 *  - gemini_key_stats (per-key call stats)
 *  - rate:*:min, rate:*:day (rate limit counters)
 *  - user_limits_cache:* (cached user limits)
 *  - alert:* (alert throttles)
 *  - failure_rate:* (failure rate buckets)
 *
 * @param {string[]} [renamedRateKeys] When provided (post-rotation), the
 *   rate-key cleanup unlinks ONLY these frozen keys instead of scanning
 *   `rate:*` — which would also delete tomorrow's freshly-created counters.
 *   Other patterns (model_health, alert, etc.) are not racing sources of
 *   truth, so they keep the SCAN+UNLINK behavior.
 */
export async function clearVolatileRedisData(renamedRateKeys, {
  redis = getRedis(), assertActive = () => {}, unlink = (...keys) => redis.unlink(...keys),
} = {}) {
  const useRotated = Array.isArray(renamedRateKeys);
  const patterns = useRotated
    ? ['model_health:*', 'user_limits_cache:*', 'alert:*', 'failure_rate:*']
    : ['model_health:*', 'rate:*', 'user_limits_cache:*', 'alert:*', 'failure_rate:*'];

  let totalDeleted = 0;

  for (const pattern of patterns) {
    let cursor = '0';
    do {
      const [nextCursor, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 200);
      cursor = nextCursor;
      if (keys.length > 0) {
        assertActive();
        totalDeleted += await unlink(...keys);
      }
    } while (cursor !== '0');
  }

  // Unlink the frozen rotated rate keys (FIX-1) — chunked to avoid huge args
  if (useRotated && renamedRateKeys.length > 0) {
    for (let i = 0; i < renamedRateKeys.length; i += 200) {
      const chunk = renamedRateKeys.slice(i, i + 200);
      assertActive();
      totalDeleted += await unlink(...chunk);
    }
  }

  // Delete single keys
  assertActive();
  totalDeleted += await unlink(KEY_STATS_HASH);

  console.info(`[DailySnapshot] Cleared ${totalDeleted} volatile Redis keys`);
  return { deleted: totalDeleted };
}

/**
 * Full daily rotation at 12 AM IST:
 *   1. Acquire single-leader Redis lock (FIX-3) — skip if another instance holds it.
 *   2. Sweep any leftover rotated keys from a failed prior run.
 *   3. Atomically rename live `rate:*:day` keys into a frozen snapshot namespace.
 *   4. Snapshot the frozen rate keys + model health + key stats to Mongo.
 *   5. Clear remaining volatile Redis data (and the frozen rotated keys).
 */
export async function runDailyRotation() {
  const redis = getRedis();
  const store = rotationStoreId(getActiveRedisUrl());
  const bounds = getYesterdayBoundsIST();
  const dateStamp = new Date(bounds.startUtc.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
  const assertActive = () => { if (getRedis() !== redis) throw rotationError('ROTATION_STORE_CHANGED'); };
  const lockKey = `daily_rotation_lock:${dateStamp}`;
  const lockToken = `${INSTANCE_ID}:${randomUUID()}`;
  const db = await getDb();
  const snapshots = db.collection(SNAPSHOT_COLLECTION);

  // Fail closed when leadership cannot be proven.
  let acquired = false;
  try {
    const result = await redis.set(lockKey, lockToken, 'EX', 3600, 'NX');
    acquired = result === 'OK';
  } catch (err) {
    console.warn('[DailySnapshot] leader lock unavailable, skipping rotation', err?.message);
    return { skipped: true, reason: 'leader_lock_unavailable' };
  }
  if (!acquired) {
    console.info(`[DailySnapshot] Another instance is rotating ${dateStamp}, skipping`);
    return { skipped: true, reason: 'leader_lock_held' };
  }

  const assertOwned = async () => {
    assertActive();
    if (await redis.get(lockKey) !== lockToken) throw rotationError('ROTATION_LOCK_LOST');
    assertActive();
  };
  const guarded = async (script, keys) => {
    assertActive();
    const result = await redis.eval(script, keys.length + 1, lockKey, ...keys, lockToken);
    if (result === -1) throw rotationError('ROTATION_LOCK_LOST');
    if (!Number.isSafeInteger(result) || result < 0) throw rotationError('ROTATION_FENCE_LOST');
    return result;
  };

  try {
    await assertOwned();
    const existing = await snapshots.findOne({ _id: dateStamp });
    if (existing?.rotation_state === 'complete') return { skipped: true, reason: 'already_complete' };
    if ((existing?.rotation_store && existing.rotation_store !== store) ||
        (existing?.rotation_state === 'snapshot_saved' && !existing.rotation_store)) {
      return { skipped: true, reason: 'rotation_store_unverified' };
    }

    // Bind the date to exactly one Redis endpoint, even when two replicas
    // briefly see different active endpoints and obtain separate Redis locks.
    const fence = { rotation_store: store, rotation_owner: lockToken };
    await assertOwned();
    let claimed;
    try {
      claimed = await snapshots.findOneAndUpdate({
        _id: dateStamp, rotation_state: { $ne: 'complete' },
        $or: [{ rotation_store: store }, { rotation_store: { $exists: false }, rotation_state: { $ne: 'snapshot_saved' } }],
      }, { $set: fence, $setOnInsert: { date: dateStamp } }, {
        upsert: true, returnDocument: 'after', writeConcern: MAJORITY, timeoutMS: 5_000,
      });
    } catch (err) {
      if (err?.code === 11000) return { skipped: true, reason: 'rotation_fence_held' };
      throw err;
    }
    if (claimed?.rotation_owner !== lockToken) throw rotationError('ROTATION_FENCE_LOST');

    const existingRotated = await listRotatedKeys(dateStamp, redis, assertActive);
    let snapshot;
    let renamedKeys = existingRotated;

    if (claimed.rotation_state !== 'snapshot_saved') {
      const newlyRotated = await rotateRateKeys(dateStamp, redis, assertActive,
        (source, target) => guarded(ROTATE_LOCKED, [source, target]));
      renamedKeys = [...new Set([...existingRotated, ...newlyRotated])];
      snapshot = await saveSnapshotToMongo(renamedKeys, { redis, date: dateStamp, bounds, assertActive, fence, assertOwned });
    }

    await assertOwned();
    const cleared = await clearVolatileRedisData(renamedKeys, {
      redis, assertActive, unlink: (...keys) => guarded(UNLINK_LOCKED, keys),
    });
    await assertOwned();
    const committed = await snapshots.updateOne(
      { _id: dateStamp, ...fence, rotation_state: 'snapshot_saved' },
      { $set: { rotation_state: 'complete', rotation_completed_at: new Date() } },
      { writeConcern: MAJORITY, timeoutMS: 5_000 },
    );
    if (!committed.acknowledged || committed.matchedCount !== 1) throw rotationError('ROTATION_FENCE_LOST');
    return { snapshot: snapshot ?? { date: dateStamp, resumed: true }, cleared };
  } catch (err) {
    if (err?.code === 'ROTATION_STORE_CHANGED') return { skipped: true, reason: 'rotation_store_changed' };
    if (err?.code === 'ROTATION_LOCK_LOST') return { skipped: true, reason: 'rotation_lock_lost' };
    throw err;
  } finally {
    const unlock = `
      if redis.call('GET', KEYS[1]) == ARGV[1] then
        return redis.call('DEL', KEYS[1])
      end
      return 0
    `;
    await redis.eval(unlock, 1, lockKey, lockToken).catch(err => {
      console.warn('[DailySnapshot] leader lock release failed', err?.message);
    });
  }
}

/**
 * Hydrate Redis with today's data from MongoDB.
 * Called on startup if Redis has no model health data.
 * Loads key stats from the api_keys collection (real-time persisted),
 * and model health from the last snapshot if available.
 */
async function proveModelHealthEmpty(redis) {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      (async () => {
        let cursor = '0';
        for (let count = 0; count < 64 && !controller.signal.aborted; count++) {
          const [next, keys] = await redis.scan(cursor, 'MATCH', 'model_health:*', 'COUNT', 128);
          if (!Array.isArray(keys) || keys.length) return false;
          if (next === '0') return !controller.signal.aborted;
          if (typeof next !== 'string' || !/^\d+$/.test(next) || next === cursor) return false;
          cursor = next;
        }
        return false;
      })(),
      new Promise(resolve => { timer = setTimeout(() => { controller.abort(); resolve(false); }, 2000); }),
    ]);
  } catch {
    // An unavailable scan is not evidence that live health data is absent.
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function acknowledgedHydrationWrites(results, planned) {
  if (!Array.isArray(results)) return 0;
  return results.slice(0, planned).filter(reply =>
    Array.isArray(reply) && reply[0] == null && Number.isInteger(reply[1]) && reply[1] >= 0).length;
}

export async function hydrateFromMongoIfNeeded() {
  const redis = getRedis();

  // Independent emptiness checks (FIX-2): model_health and gemini_key_stats
  // hydrate independently. A populated model_health no longer skips key-stats.
  const modelHealthEmpty = await proveModelHealthEmpty(redis);
  let keyStatsEmpty = false;
  try {
    if (typeof redis.hlen === 'function') {
      const len = await redis.hlen(KEY_STATS_HASH);
      keyStatsEmpty = len === 0;
    } else {
      const exists = await redis.exists?.(KEY_STATS_HASH);
      keyStatsEmpty = exists === 0;
    }
  } catch (err) {
    console.warn('[DailySnapshot] hydrate: gemini_key_stats check failed', err?.message);
  }

  if (!modelHealthEmpty && !keyStatsEmpty) {
    console.info('[DailySnapshot] Redis already populated, skipping hydration');
    return { hydrated: false };
  }

  const db = await getDb();
  let restoredKeyStats = 0;
  let restoredModels = 0;
  let unconfirmed = 0;

  // Hydrate gemini_key_stats from api_keys collection (real-time persisted)
  if (keyStatsEmpty) {
    try {
      // Encrypted mode keeps stats on the credential record, keyed by credential ID.
      const apiKeys = KEY_POOL_ENCRYPTED
        ? (await db.collection('credentials').find(
            { 'legacy_state.stats.calls': { $gt: 0 } },
            { projection: { credential_id: 1, 'legacy_state.stats': 1 } },
          ).toArray()).map(doc => ({ key: doc.credential_id, stats: doc.legacy_state.stats }))
        : await db.collection('api_keys').find(
            { 'stats.calls': { $gt: 0 } },
            { projection: { key: 1, stats: 1 } },
          ).toArray();

      if (apiKeys.length > 0) {
        const { createHash } = await import('crypto');
        const pipeline = redis.pipeline();
        let planned = 0;
        for (const doc of apiKeys) {
          if (doc.stats && doc.key) {
            const hash = createHash('sha256').update(doc.key).digest('hex').slice(0, 6);
            const masked = doc.key.slice(0, 4) + '…' + hash + '…' + doc.key.slice(-4);
            pipeline.hset(KEY_STATS_HASH, masked, JSON.stringify(doc.stats));
            planned++;
          }
        }
        if (planned) {
          const results = await pipeline.exec().catch(() => null);
          restoredKeyStats = acknowledgedHydrationWrites(results, planned);
          unconfirmed += planned - restoredKeyStats;
        }
      }
    } catch (err) {
      console.warn('[DailySnapshot] hydrate: gemini_key_stats restore failed', err?.message);
    }
  }

  // Hydrate model_health from the most recent snapshot
  if (modelHealthEmpty) {
    try {
      const date = todayIST();
      const snapshot = await db.collection(SNAPSHOT_COLLECTION).findOne({ _id: date })
        || await db.collection(SNAPSHOT_COLLECTION).findOne({}, { sort: { _id: -1 } });

      if (snapshot?.model_health?.length > 0) {
        const pipeline = redis.pipeline();
        for (const m of snapshot.model_health) {
          const key = `model_health:${m.model}`;
          pipeline.hset(key,
            'success', String(m.success || 0),
            'fail_503', String(m.fail_503 || 0),
            'fail_timeout', String(m.fail_timeout || 0),
            'fail_other', String(m.fail_other || 0),
            'total_latency_ms', String(m.total_latency_ms || 0),
            'last_updated', String(Date.now()),
          );
        }
        const results = await pipeline.exec().catch(() => null);
        restoredModels = acknowledgedHydrationWrites(results, snapshot.model_health.length);
        unconfirmed += snapshot.model_health.length - restoredModels;
      }
    } catch (err) {
      console.warn('[DailySnapshot] hydrate: model_health restore failed', err?.message);
    }
  }

  if (unconfirmed) console.warn('[DailySnapshot] Some snapshot writes were not acknowledged', { count: unconfirmed });
  const hydrated = restoredKeyStats + restoredModels > 0;
  if (hydrated) console.info(`[DailySnapshot] Hydrated Redis (${restoredKeyStats} key stats, ${restoredModels} models)`);
  return { hydrated, keyStats: restoredKeyStats, models: restoredModels, ...(unconfirmed && { unconfirmed }) };
}

/**
 * Get snapshot for a specific date.
 */
export async function getSnapshot(date) {
  const db = await getDb();
  return db.collection(SNAPSHOT_COLLECTION).findOne({ _id: date });
}

/**
 * List recent snapshots.
 */
export async function listSnapshots(limit = 30) {
  const db = await getDb();
  return db.collection(SNAPSHOT_COLLECTION)
    .find({}, { projection: { model_health: 0, key_stats: 0, daily_usage: 0 } })
    .sort({ _id: -1 })
    .limit(limit)
    .toArray();
}
