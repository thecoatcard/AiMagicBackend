import { randomUUID } from 'node:crypto';
import { credentialMatchesAccount } from '../auth/credentialIdentity.js';
import Redis from 'ioredis';
import { config } from '../config.js';
import { findDeveloperKeyByHash } from '../db/developerApiKeys.js';
import { getUser } from '../db/users.js';
import { getActiveRedisUrl, getRedis as getActiveRedis, redisEvents as activeRedisEvents } from '../redis/client.js';
import { runScript } from '../redis/scripts.js';

const CHANNEL = 'developer:keys:invalidate';
const EPOCH = 'developer:keys:epoch';
const REVISION = 'developer:keys:revision';
const KEY_PREFIX = 'developer:key:';
const ACCOUNT_PREFIX = 'developer:account:';
const MEMORY_TTL_MS = 30_000;
const REDIS_TTL_SECONDS = 300;
const MAX_MEMORY_ENTRIES = 10_000;
const SUBSCRIBER_RETRY_MS = 1000;
const INVALIDATION_TIMEOUT_MS = 750;

// Epochs fence off entries from before a subscriber gap or Redis failover.
// Revisions also reject old L2 entries when a targeted deletion misses an evicted account index.
const RESET = `
-- developer key cache: reset
redis.call('SET', KEYS[1], ARGV[1])
redis.call('SET', KEYS[2], ARGV[1])
redis.call('PUBLISH', ARGV[2], ARGV[3])
return 1
`;

const FILL = `
-- developer key cache: fill
if redis.call('GET', KEYS[1]) ~= ARGV[1] or redis.call('GET', KEYS[2]) ~= ARGV[2] then
  return 0
end
redis.call('SADD', KEYS[4], ARGV[4])
redis.call('EXPIRE', KEYS[4], ARGV[5])
redis.call('SET', KEYS[3], ARGV[3], 'EX', ARGV[5])
return 1
`;

const INVALIDATE = `
-- developer key cache: invalidate
if ARGV[4] ~= '' then
  for _, hash in ipairs(redis.call('SMEMBERS', KEYS[2])) do
    redis.call('DEL', ARGV[4] .. hash)
  end
end
redis.call('DEL', KEYS[2])
redis.call('SET', KEYS[1], ARGV[1])
redis.call('PUBLISH', ARGV[2], ARGV[3])
return 1
`;

function parseJson(raw) {
  try { return JSON.parse(raw); } catch { return null; }
}

function openStandbyRedis(url) {
  const redis = new Redis(url, {
    lazyConnect: true,
    connectTimeout: INVALIDATION_TIMEOUT_MS,
    enableReadyCheck: false,
    retryStrategy: () => null,
  });
  // Transport errors can include connection details. Report failures at the call site.
  redis.on('error', () => {});
  return redis;
}

async function withInvalidationDeadline(publish) {
  let timeout;
  try {
    await Promise.race([
      publish(),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Redis invalidation timed out')), INVALIDATION_TIMEOUT_MS);
        timeout.unref();
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

async function materializeGrant(record) {
  if (!record) return { accountEmail: null, value: null };

  const accountEmail = record.account_email;
  const user = await getUser(accountEmail, { authOnly: true });
  if (!credentialMatchesAccount(record.account_id, user)) return { accountEmail, value: null };
  const expiresAt = user.premium_expires_at;

  return {
    accountEmail,
    value: {
      keyId: record.key_id,
      accountEmail,
      scopes: record.scopes,
      revoked: record.revoked_at != null,
      account: {
        plan: user.plan ?? null,
        role: user.role ?? null,
        status: user.status ?? null,
        developerApiAccess: user.developer_api_access === true,
        // An empty string preserves invalid dates, while null represents indefinite premium.
        premiumExpiresAt: expiresAt == null ? null : (new Date(expiresAt).toJSON() ?? ''),
      },
    },
  };
}

async function lookupInMongo(hash) {
  return materializeGrant(await findDeveloperKeyByHash(hash));
}

/** Creates an isolated L1 and subscriber, with injectable Redis and clock. */
export function createKeyCache({
  getRedis = getActiveRedis,
  getStandbyRedisUrls = () => [],
  createStandbyRedis = openStandbyRedis,
  redisEvents,
  now = Date.now,
  requireFreshPositive = false,
} = {}) {
  const memory = new Map();
  let cacheRedis = null;
  let localRevision = 0;
  let lifecycle = null;
  let reconnect = () => {};

  function dropMemory({ hash, email, all }) {
    localRevision += 1;
    if (all) {
      memory.clear();
    } else if (hash) {
      memory.delete(hash);
    } else {
      for (const [cachedHash, entry] of memory) {
        if (entry.accountEmail === email) memory.delete(cachedHash);
      }
    }
  }

  function remember(hash, entry) {
    if (memory.size >= MAX_MEMORY_ENTRIES) memory.delete(memory.keys().next().value);
    memory.set(hash, { ...entry, expiresAt: now() + MEMORY_TTL_MS });
    return entry.value;
  }

  async function confirmCachedGrant(hash, value) {
    if (!requireFreshPositive || !value || value.revoked === true) return value;
    // A subscriber gap on another process cannot keep a revoked key usable.
    const current = await findDeveloperKeyByHash(hash);
    if (!current || current.key_id !== value.keyId || current.account_email !== value.accountEmail) return null;
    return (await materializeGrant(current)).value;
  }

  async function lookupKey(hash) {
    if (typeof hash !== 'string' || !hash) return null;
    const key = KEY_PREFIX + hash;
    // Retry a raced read once. A busy invalidation stream can't starve a lookup.
    for (let attempt = 0; attempt < 2 && cacheRedis; attempt += 1) {
      const redis = cacheRedis;
      const atRevision = localRevision;
      const hit = memory.get(hash);
      if (hit && hit.expiresAt > now()) return confirmCachedGrant(hash, hit.value);
      memory.delete(hash);

      let epoch, revision, raw;
      try {
        [epoch, revision, raw] = await redis.mget(EPOCH, REVISION, key);
      } catch {
        break;
      }
      if (atRevision !== localRevision) continue;
      if (!epoch || !revision) break;
      const cached = parseJson(raw);
      if (cached?.epoch === epoch && cached.revision === revision && cached.value?.account) {
        const cachedGrant = remember(hash, { accountEmail: cached.value.accountEmail, value: cached.value });
        return confirmCachedGrant(hash, cachedGrant);
      }

      const entry = await lookupInMongo(hash);
      if (atRevision !== localRevision) continue;
      if (!entry.value) return remember(hash, entry);

      let written;
      try {
        written = await runScript(redis, FILL, 4, EPOCH, REVISION, key, ACCOUNT_PREFIX + entry.accountEmail,
          epoch, revision, JSON.stringify({ epoch, revision, value: entry.value }), hash, REDIS_TTL_SECONDS);
      } catch {
        break;
      }
      if (written === 1 && atRevision === localRevision) return remember(hash, entry);
    }

    // A subscriber gap can hide any invalidation. Use neither cache tier in that window.
    return (await lookupInMongo(hash)).value;
  }

  async function invalidate(message, target, prefix = '') {
    dropMemory(message);
    const revision = randomUUID();
    const payload = JSON.stringify(message);
    const publish = redis => runScript(redis, INVALIDATE, 2, REVISION, target, revision, CHANNEL, payload, prefix);

    // Processes can choose different active endpoints. Update reachable peers in parallel.
    async function publishToStandbys() {
      const results = await Promise.allSettled([...new Set(getStandbyRedisUrls())].map(async url => {
        const redis = createStandbyRedis(url);
        try {
          await withInvalidationDeadline(() => publish(redis));
        } finally {
          redis.disconnect();
        }
      }));
      return results.every(result => result.status === 'fulfilled');
    }

    const [active, standbys] = await Promise.allSettled([
      withInvalidationDeadline(() => publish(getRedis())),
      publishToStandbys(),
    ]);
    if (active.status === 'rejected') reconnect();
    if (active.status === 'rejected' || standbys.status === 'rejected' || !standbys.value) {
      // Redis errors can carry URLs and command arguments containing cached hashes.
      throw new Error('Developer key cache invalidation failed');
    }
  }

  function invalidateKey(hash) {
    return invalidate({ hash }, KEY_PREFIX + hash);
  }

  function invalidateAccount(email) {
    const normalized = email.toLowerCase();
    return invalidate({ email: normalized }, ACCOUNT_PREFIX + normalized, KEY_PREFIX);
  }

  function startKeyInvalidationSubscriber(eventSource = redisEvents) {
    if (lifecycle) return lifecycle;
    let connection = null;
    let retry = null;
    let stopped = false;

    function reset() {
      clearTimeout(retry);
      retry = null;
      cacheRedis = null;
      dropMemory({ all: true });
      const previous = connection;
      connection = null;
      previous?.disconnect();
    }

    function scheduleRetry() {
      reset();
      retry = setTimeout(open, SUBSCRIBER_RETRY_MS);
      retry.unref();
    }

    function open() {
      if (stopped) return;
      let redis, subscriber;
      try {
        redis = getRedis();
        subscriber = redis.duplicate({ enableAutoPipelining: false });
      } catch {
        scheduleRetry();
        return;
      }
      connection = subscriber;

      const unavailable = () => {
        if (connection === subscriber) scheduleRetry();
      };
      subscriber.on('error', unavailable);
      subscriber.on('close', unavailable);
      subscriber.on('end', unavailable);
      subscriber.on('message', (channel, raw) => {
        if (connection !== subscriber || channel !== CHANNEL) return;
        const message = parseJson(raw);
        if (typeof message?.hash === 'string' && message.hash) dropMemory({ hash: message.hash });
        else if (typeof message?.email === 'string' && message.email) dropMemory({ email: message.email });
        else if (message?.all === true) dropMemory({ all: true });
      });

      async function subscribe() {
        try {
          await subscriber.subscribe(CHANNEL);
          if (connection !== subscriber) return;
          await runScript(redis, RESET, 2, EPOCH, REVISION, randomUUID(), CHANNEL, JSON.stringify({ all: true }));
          if (connection === subscriber) cacheRedis = redis;
        } catch {
          unavailable();
        }
      }

      void subscribe();
    }

    const onFailover = () => {
      reset();
      open();
    };
    reconnect = scheduleRetry;
    lifecycle = {
      stop() {
        if (stopped) return;
        stopped = true;
        eventSource?.off('failover', onFailover);
        reset();
        reconnect = () => {};
        lifecycle = null;
      },
    };

    eventSource?.on('failover', onFailover);
    open();
    return lifecycle;
  }

  return { lookupKey, invalidateKey, invalidateAccount, startKeyInvalidationSubscriber };
}

// Wiring is lazy so importing authentication or mutation code doesn't start Redis.
const keyCache = createKeyCache({
  requireFreshPositive: true,
  getStandbyRedisUrls() {
    const urls = config.redisUrls ?? [];
    if (urls.length < 2) return [];
    const activeUrl = getActiveRedisUrl();
    return urls.filter(url => url !== activeUrl);
  },
});
export const { lookupKey, invalidateKey, invalidateAccount } = keyCache;
export const startKeyInvalidationSubscriber = () => keyCache.startKeyInvalidationSubscriber(activeRedisEvents);
