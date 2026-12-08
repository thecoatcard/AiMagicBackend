import { config } from '../config.js';
import { getSystemConfigCached } from '../redis/systemConfig.js';
import { HOURLY_LIMIT_FIELDS } from '../developer/hourlyLimits.js';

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
