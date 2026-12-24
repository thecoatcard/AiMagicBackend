import { randomInt } from 'node:crypto';
import { getRedis } from '../redis/client.js';
import { config } from '../config.js';
import { isCanonicalAccountId } from './credentialIdentity.js';

const OTP_PREFIX = 'otp:';
const OTP_ATTEMPTS_PREFIX = 'otp_attempts:';
const MAX_ATTEMPTS = 5;

function otpKey(email, scope) {
  const normalized = email.toLowerCase();
  return scope ? `${OTP_PREFIX}${scope}:${normalized}` : `${OTP_PREFIX}${normalized}`;
}

function attemptsKey(email, scope) {
  const normalized = email.toLowerCase();
  return scope ? `${OTP_ATTEMPTS_PREFIX}${scope}:${normalized}` : `${OTP_ATTEMPTS_PREFIX}${normalized}`;
}

/**
 * Generate a cryptographically random 6-digit OTP value (no Redis side-effects).
 */
export function createOtpValue() {
  return String(randomInt(100000, 1000000));
}

/**
 * Persist an OTP for an email in Redis with the configured TTL.
 * Does NOT reset the attempts counter (preserves lockout across resends).
 * The attempts counter is given the same TTL so it expires with the OTP window.
 */
export async function persistOtp(email, otp, scope, { issuanceAccountId } = {}) {
  const ttlSeconds = Math.ceil(config.otpTtlMs / 1000);
  const redis = getRedis();

  // Set OTP with TTL. Ensure attempts key has a TTL bounded by the OTP window
  // so attempts naturally expire (instead of growing forever or being reset).
  const expiresAtMs = Date.now() + ttlSeconds * 1000;
  // The same atomic Redis record contains the code and its issuance identity.
  // '~' denotes an account absent at issuance; old numeric values remain legacy-only.
  if (issuanceAccountId !== undefined && issuanceAccountId !== null && !isCanonicalAccountId(issuanceAccountId)) throw new Error('Invalid OTP issuance identity');
  const stored = issuanceAccountId === undefined ? otp : `${otp}:${issuanceAccountId ?? '~'}`;
  const acknowledgment = await redis.set(otpKey(email, scope), stored, 'EX', ttlSeconds);
  if (acknowledgment !== 'OK') throw new Error('OTP persistence not acknowledged');
  // EXPIRE is a no-op if the key doesn't exist; harmless if no attempts yet.
  await redis.expire(attemptsKey(email, scope), ttlSeconds);
  return { expiresAtMs };
}

/**
 * Generate a 6-digit OTP, store it in Redis with TTL, return the OTP.
 * Backward-compatible composition of createOtpValue + persistOtp for callers
 * that want a single-shot generate-and-persist.
 */
export async function generateOtp(email) {
  const otp = createOtpValue();
  await persistOtp(email, otp);
  return otp;
}

/**
 * Verify an OTP for an email.
 * Returns { valid: true } or { valid: false, reason }
 * Deletes the OTP on success. Increments fail counter.
 *
 * Uses a Lua script to make read-compare-delete atomic, preventing a
 * race where two concurrent requests both validate the same OTP.
 */
export async function verifyOtp(email, otp, scope) {
  const redis = getRedis();

  // Atomic Lua script:
  //   1. Check attempt count — return -1 if locked out
  //   2. Get stored OTP — return 0 if missing/expired
  //   3. Compare OTP — return 1 if mismatch (and increment attempts)
  //   4. Delete OTP + attempts — return 2 on success
  const luaScript = `
    local attempts = tonumber(redis.call('GET', KEYS[2])) or 0
    if attempts >= tonumber(ARGV[2]) then return -1 end

    local stored = redis.call('GET', KEYS[1])
    if not stored then return 0 end

    local code, account = string.match(stored, '^(%d%d%d%d%d%d):([%w_%-%~]+)$')
    if (code or stored) ~= ARGV[1] then
      local ttl = redis.call('TTL', KEYS[1])
      if ttl > 0 then
        redis.call('SET', KEYS[2], attempts + 1, 'EX', ttl)
      end
      return 1
    end

    redis.call('DEL', KEYS[1])
    redis.call('DEL', KEYS[2])
    if account then return {2, account} end
    return 2
  `;

  const result = await redis.eval(
    luaScript,
    2,
    otpKey(email, scope),
    attemptsKey(email, scope),
    String(otp),
    String(MAX_ATTEMPTS),
  );

  if (result === -1) return { valid: false, reason: 'too_many_attempts' };
  if (result === 0)  return { valid: false, reason: 'otp_expired_or_not_found' };
  if (result === 1)  return { valid: false, reason: 'invalid_otp' };
  if (result === 2)  return { valid: true };
  if (Array.isArray(result) && result.length === 2 && result[0] === 2 && (result[1] === '~' || isCanonicalAccountId(result[1]))) {
    return { valid: true, issuanceAccountId: result[1] === '~' ? null : result[1] };
  }
  throw new Error('OTP verification result was not acknowledged');
}
