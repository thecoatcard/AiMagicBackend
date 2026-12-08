import { getRedis } from '../redis/client.js';
import { KEY_REQUESTS_PER_MINUTE } from './limits.js';

const MINUTE_MS = 60_000;
const COUNTER_TTL_SECONDS = 120;

export async function checkKeyRate(keyId, { now = Date.now, log = console } = {}) {
  const time = now();
  const minute = Math.floor(time / MINUTE_MS);
  const resetSeconds = Math.ceil((MINUTE_MS - time % MINUTE_MS) / 1000);
  const limit = KEY_REQUESTS_PER_MINUTE;
  const key = `developer:rpm:${keyId}:${minute}`;

  try {
    const redis = getRedis();
    if (redis.status !== 'ready') throw new Error('Redis not ready');

    const results = await redis.multi().incr(key).expire(key, COUNTER_TTL_SECONDS).exec();
    const count = results?.[0]?.[1];
    if (results?.some(([error]) => error) || !Number.isSafeInteger(count) || results?.[1]?.[1] !== 1) {
      throw new Error('Developer API rate counter transaction failed');
    }
    return { allowed: count <= limit, limit, remaining: Math.max(0, limit - count), resetSeconds };
  } catch {
    log.warn({ keyId }, 'Developer API rate counter unavailable');
    return { allowed: false, unavailable: true, limit, remaining: 0, resetSeconds };
  }
}

export function setRateHeaders(reply, { allowed, limit, remaining, resetSeconds }) {
  reply.header('x-ratelimit-limit-requests', String(limit));
  reply.header('x-ratelimit-remaining-requests', String(remaining));
  reply.header('x-ratelimit-reset-requests', `${resetSeconds}s`);
  if (!allowed) reply.header('retry-after', String(resetSeconds));
}
