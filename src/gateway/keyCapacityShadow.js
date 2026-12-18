import { PROVIDER_ERROR_CLASS as C } from './providerErrors.js';
import { SHARED_PROVIDER_PRODUCTS } from './sharedPoolProducts.js';

const WINDOW = 5 * 60_000;
const MAX_WINDOW_ATTEMPTS = 1_000_000;
const MIN = 30;
const pools = new Set([...SHARED_PROVIDER_PRODUCTS, 'coatcard', 'shared']);
const invalid = new Set([C.KEY_INVALID, C.KEY_LEAKED, C.KEY_PERMISSION]);

export function classifyKeyShadowVerdict(reply) {
  if (!reply) return null;
  if (invalid.has(reply.providerErrorClass)) return 'invalid';
  if (reply.providerStatus === 429 && reply.providerErrorClass === C.RATE_LIMITED) return 'throttled';
  if (reply.status === 'SUCCEEDED' || reply.retryReason === 'empty_text' ||
      (Number.isInteger(reply.providerStatus) && reply.providerStatus >= 400 && reply.providerStatus <= 599)) return 'other_observed';
  return null;
}

export function createKeyCapacityShadow({ now = Date.now } = {}) {
  const rows = new Map();
  return {
    observe(pool, verdict) {
      if (!pools.has(pool) || !['invalid', 'throttled', 'other_observed'].includes(verdict)) return;
      const window = Math.floor(now() / WINDOW);
      for (const slot of rows.keys()) if (slot < window - 1 || slot > window) rows.delete(slot);
      if (!rows.has(window)) rows.set(window, new Map());
      const active = rows.get(window);
      if (!active.has(pool)) active.set(pool, { count: 0, throttled: 0, invalid: 0 });
      const row = active.get(pool);
      if (row.count >= MAX_WINDOW_ATTEMPTS) return;
      row.count++;
      if (verdict !== 'other_observed') row[verdict]++;
    },
    snapshot(pool) {
      if (!pools.has(pool)) return null;
      const observedAt = now();
      const window = Math.floor(observedAt / WINDOW);
      const current = rows.get(window)?.get(pool);
      const prior = rows.get(window - 1)?.get(pool);
      if (!current || !prior || Math.min(current.count, prior.count) < MIN) return null;
      return { id: 11, observedAt, samples: Math.min(current.count, prior.count), stats: {
        cooldownRate: current.throttled / current.count, baselineCooldownRate: prior.throttled / prior.count,
        invalidKeyRate: current.invalid / current.count, baselineInvalidKeyRate: prior.invalid / prior.count,
      } };
    },
  };
}

export const keyCapacityShadow = createKeyCapacityShadow();
