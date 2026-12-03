// Runtime switch for the queue based fast path. The owner sets it on the admin system page.
// The request path only reads config.fastPathOverride (memory), so it never waits for Redis.
import { config } from '../../config.js';
import { getSystemConfig } from '../../redis/systemConfig.js';

const REFRESH_MS = 5_000;

/** '1' turns the fast path on, '0' off, anything else follows the environment default. */
export function applyFastPathSetting(value) {
  config.fastPathOverride = value === '1' ? true : value === '0' ? false : null;
}

/**
 * Loads the setting now and then every few seconds, so a change made on another instance
 * is picked up. A failed read keeps the last known value. Returns a function that stops it.
 */
export function startFastPathRefresh({ read = () => getSystemConfig('gateway_fast_path') } = {}) {
  const refresh = () => read().then(applyFastPathSetting).catch(() => {});
  refresh();
  const timer = setInterval(refresh, REFRESH_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
