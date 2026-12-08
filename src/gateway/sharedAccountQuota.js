import { config } from '../config.js';
import { getSystemConfigCached } from '../redis/systemConfig.js';
import { HOURLY_LIMIT_FIELDS } from '../developer/hourlyLimits.js';
import { getRedis } from '../redis/client.js';

export const SHARED_HOURLY_DEFAULTS = Object.freeze({ requests: 600, tokens: 2_000_000 });
export const SHARED_HOUR_MS = 3_600_000;

export function sharedAccountHour(now = Date.now()) {
  return Math.floor(now / SHARED_HOUR_MS);
}

export function sharedAccountQuotaKey(email) {
  return 'gateway:quota:account:v1:' + encodeURIComponent(email.toLowerCase());
}

// The existing owner settings become shared when the rollout is enabled.
export async function getSharedAccountQuota() {
  const mode = config.gatewaySharedPoolMode;
  if (mode !== 'shadow' && mode !== 'enforce') return undefined;
  const read = async unit => {
    const field = HOURLY_LIMIT_FIELDS[unit];
    const [raw, enabled] = await Promise.all([
      getSystemConfigCached(field), getSystemConfigCached(field + '_enabled'),
    ]);
    if (enabled === '0') return 0;
    const value = Number(raw);
    return Number.isSafeInteger(value) && value > 0 ? value : SHARED_HOURLY_DEFAULTS[unit];
  };
  const [requests, tokens] = await Promise.all([read('requests'), read('tokens')]);
  return { mode, requests, tokens };
}

// Read the same atomic account balance used by admission so the dashboard
// reports current cross-product/API usage even before Mongo persistence runs.
export async function getSharedAccountUsage(email) {
  const quota = await getSharedAccountQuota();
  if (quota?.mode !== 'enforce') return null;

  try {
    const now = Date.now();
    const hour = sharedAccountHour(now);
    const raw = await getRedis().get(sharedAccountQuotaKey(email));
    let requestsUsed = 0;
    let tokensUsed = 0;
    if (raw) {
      const match = /^(\d+),(\d+),(\d+)$/.exec(raw);
      if (!match) return null;
      const bucket = Number(match[1]);
      const savedRequests = Number(match[2]);
      const savedTokens = Number(match[3]);
      if (![bucket, savedRequests, savedTokens].every(Number.isSafeInteger)) return null;
      if (bucket === hour) {
        requestsUsed = savedRequests;
        tokensUsed = savedTokens;
      }
    }
    const balance = (used, limit) => ({
      used,
      limit: limit || null,
      remaining: limit ? Math.max(0, limit - used) : null,
      enabled: limit > 0,
    });
    return {
      requests: balance(requestsUsed, quota.requests),
      tokens: balance(tokensUsed, quota.tokens),
      reset_in_seconds: Math.max(0, Math.ceil(((hour + 1) * SHARED_HOUR_MS - now) / 1000)),
    };
  } catch {
    return null;
  }
}
