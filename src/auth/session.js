import { randomBytes } from 'crypto';
import jwt from 'jsonwebtoken';
import { getRedis } from '../redis/client.js';
import { config } from '../config.js';
import { isCanonicalAccountId } from './credentialIdentity.js';
import { getMaxSessionsUser, getMaxSessionsAdmin } from '../redis/systemConfig.js';

const SESSION_PREFIX = 'sessions:v2:'; // Using v2 prefix to avoid collisions with old session keys

// Each client app gets its own session slot, so signing in to one app never
// logs the user out of another. No client means the original shared slot.
export const ADMIN_MOBILE_CLIENT = 'admin-mobile';
export const COATCARD_DESKTOP_CLIENT = 'coatcard';
export const FLOW_ANDROID_CLIENT = 'flow_android';
export const SESSION_CLIENTS = ['web', 'flow', 'dictation', 'interview', 'extension', 'cli', COATCARD_DESKTOP_CLIENT, ADMIN_MOBILE_CLIENT, FLOW_ANDROID_CLIENT];

function normalizeClient(client) {
  return SESSION_CLIENTS.includes(client) ? client : null;
}

function sessionKey(email, client = null) {
  const app = normalizeClient(client);
  return app ? `${SESSION_PREFIX}${email}:${app}` : `${SESSION_PREFIX}${email}`;
}

// Lua script: atomically ZADD + EXPIRE + ZREMRANGEBYRANK to prevent
// race conditions where concurrent logins exceed the session limit.
const CREATE_SESSION_LUA = `
  local key = KEYS[1]
  local score = tonumber(ARGV[1])
  local sessionId = ARGV[2]
  local ttl = tonumber(ARGV[3])
  local limit = tonumber(ARGV[4])
  redis.call('ZADD', key, score, sessionId)
  redis.call('EXPIRE', key, ttl)
  local removed = redis.call('ZREMRANGEBYRANK', key, 0, -(limit + 1))
  return removed
`;

/**
 * Create a new session for the user.
 * - Generates a unique sessionId
 * - Stores in a Redis Sorted Set (ZSET) to allow multiple devices
 * - Enforces limits per client app: 3 for admins/owners, 1 for regular users
 * - Returns a signed JWT and whether the oldest session was kicked out
 *
 * @param {string} email
 * @param {string} [role='user']
 * @param {string} [plan='free']
 * @param {string|null} [client] app slot (web, flow, dictation, ...); null keeps the shared slot
 * @returns {{ token: string, wasSuperseded: boolean }}
 */
export async function createSession(email, role = 'user', plan = 'free', client = null, { accountId } = {}) {
  const configuredTtlSeconds = parseDurationToSeconds(config.jwtExpiresIn);
  const ttlSeconds = client === FLOW_ANDROID_CLIENT ? Math.min(300, configuredTtlSeconds) : configuredTtlSeconds;
  const redis = getRedis();
  const sessionId = randomBytes(32).toString('hex');
  const app = normalizeClient(client);
  const key = sessionKey(email, app);

  // Role-based session limits
  const limit = (role === 'admin' || role === 'owner') 
    ? await getMaxSessionsAdmin() 
    : await getMaxSessionsUser();

  // Strictly monotonic score: combine wall-clock with a Redis-backed counter
  // so concurrent createSession calls within the same millisecond still
  // produce distinct, ordered ZSET scores (older sessions evict first).
  const counter = await redis.incr('session_score_counter');
  const score = Date.now() * 1000 + (counter % 1000);

  // Atomic: ZADD + EXPIRE + ZREMRANGEBYRANK in a single Lua call
  const removedCount = await redis.eval(CREATE_SESSION_LUA, 1, key, score, sessionId, ttlSeconds, limit);

  const token = jwt.sign(
    { email, sessionId, role, plan, ...(app ? { client: app } : {}),
      ...(isCanonicalAccountId(accountId) && { account_id: accountId }) },
    config.jwtSecret,
    { expiresIn: ttlSeconds }
  );

  return { token, wasSuperseded: removedCount > 0 };
}

/**
 * Validate a JWT token and verify the specific session is still active in Redis.
 * Returns { valid: true, ... } or { valid: false, reason }
 */
export async function validateSession(token) {
  let payload;
  try {
    payload = jwt.verify(token, config.jwtSecret);
  } catch (err) {
    return { valid: false, reason: err.name === 'TokenExpiredError' ? 'token_expired' : 'invalid_token' };
  }

  const { email, sessionId, role, plan, client } = payload;
  const key = sessionKey(email, client);

  // Check if this specific sessionId still exists in the Sorted Set
  const score = await getRedis().zscore(key, sessionId);

  if (!score) {
    // Session was either never created, manually logged out, 
    // or superseded by a newer device/expired.
    return { valid: false, reason: 'session_superseded' };
  }

  // Optional: update timestamp to keep session at the "top" of the stack (sliding window)
  // await getRedis().zadd(key, Date.now(), sessionId);

  return { valid: true, email, sessionId, client: normalizeClient(client), role: role ?? 'user', plan: plan ?? 'free',
    ...(isCanonicalAccountId(payload.account_id) && { accountId: payload.account_id }) };
}

/**
 * Invalidate session(s) for a user.
 * @param {string} email
 * @param {string} [sessionId] - if provided, only that specific device is logged out.
 *                               if null, ALL devices for this user are logged out.
 * @param {string|null} [client] - app slot the sessionId belongs to.
 */
// An Android OTP bootstrap is usable exactly once, even under concurrent enrollment.
export async function consumeAndroidBootstrap(email, sessionId) {
  return await getRedis().zrem(sessionKey(email, FLOW_ANDROID_CLIENT), sessionId) === 1;
}

export async function invalidateSession(email, sessionId = null, client = null) {
  const redis = getRedis();
  if (sessionId) {
    await redis.zrem(sessionKey(email, client), sessionId);
  } else {
    await redis.del(sessionKey(email), ...SESSION_CLIENTS.map(app => sessionKey(email, app)));
  }
}

/**
 * Parse a JWT-style duration string (e.g. '7d', '24h', '30m', '3600s', or plain seconds)
 * into seconds, which is passed to both the signing and session stores.
 */
function parseDurationToSeconds(val) {
  const match = /^(\d+)(d|h|m|s)?$/i.exec(String(val).trim());
  const scale = { d: 86400, h: 3600, m: 60, s: 1 };
  const seconds = match ? Number(match[1]) * scale[(match[2] || 's').toLowerCase()] : NaN;
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 2_147_483_647) {
    throw new Error('JWT_EXPIRES_IN must be a positive duration in seconds or use a d, h, m or s suffix');
  }
  return seconds;
}
