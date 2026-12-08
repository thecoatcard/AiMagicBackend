import { getSystemConfigCached } from '../redis/systemConfig.js';
import { ACCOUNT_LIMITS } from './limits.js';

export const HOURLY_LIMIT_FIELDS = {
  requests: 'developer_api_hourly_requests',
  tokens: 'developer_api_hourly_tokens',
};

export function hourlyLimitSettings(config, defaults = ACCOUNT_LIMITS) {
  const settings = {};
  for (const [unit, field] of Object.entries(HOURLY_LIMIT_FIELDS)) {
    const limit = Number(config[field]);
    settings[field] = Number.isSafeInteger(limit) && limit > 0 ? limit : defaults[unit];
    settings[field + '_enabled'] = config[field + '_enabled'] !== '0';
  }
  return settings;
}

export async function readDeveloperHourlyLimits() {
  const fields = Object.values(HOURLY_LIMIT_FIELDS).flatMap(field => [field, field + '_enabled']);
  const values = await Promise.all(fields.map(field => getSystemConfigCached(field)));
  const settings = hourlyLimitSettings(Object.fromEntries(fields.map((field, i) => [field, values[i]])));
  return {
    requests: settings.developer_api_hourly_requests_enabled ? settings.developer_api_hourly_requests : 0,
    tokens: settings.developer_api_hourly_tokens_enabled ? settings.developer_api_hourly_tokens : 0,
  };
}
