import Redis from 'ioredis';
import { EventEmitter } from 'node:events';
import { config } from '../config.js';

let client;
let primaryUrl;
export const redisEvents = new EventEmitter();

/** A process cannot promote an independent backup. Reconnect to the shared HA endpoint. */
export function getActiveRedisUrl() {
  primaryUrl ??= config.redisUrls[0] ?? null;
  return primaryUrl;
}

export function getRedis() {
  client ??= createClient(getActiveRedisUrl());
  return client;
}

/** Compatibility for internal callers: app-local Redis switching is no longer allowed. */
export async function switchToNextRedis() {
  return false;
}

function createClient(url) {
  if (!url) throw new Error('Redis primary URL is not configured');
  const local = new Redis(url, {
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    enableAutoPipelining: true,
    retryStrategy(times) {
      return Math.min(times * 200, 10_000);
    },
    reconnectOnError(error) {
      // Reconnect to the same endpoint without resending an uncertain write.
      return /^(READONLY|MASTERDOWN)\b/i.test(error?.message ?? '');
    },
  });
  local.on('error', () => console.warn('[Redis] shared primary connection unavailable'));
  local.on('connect', () => console.info('[Redis] connected to shared primary'));
  const client = local;
  return client;
}
