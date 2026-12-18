import { SHARED_PROVIDER_PRODUCTS } from './sharedPoolProducts.js';

const HOUR_MS = 60 * 60_000;
const HOUR_HISTORY = 7 * 24;
const products = new Set([...SHARED_PROVIDER_PRODUCTS, 'coatcard']);
const MAX = 1_000_000;
const MIN = 30;
const PEAK_RATE = .1;

export function createFallbackHeadroomShadow({ now = Date.now } = {}) {
  const windows = new Map();
  function prune(hour) {
    for (const slot of windows.keys()) if (slot < hour - HOUR_HISTORY || slot > hour) windows.delete(slot);
  }
  return {
    record(product, exhausted) {
      if (!products.has(product) || typeof exhausted !== 'boolean') return;
      const hour = Math.floor(now() / HOUR_MS);
      prune(hour);
      if (!windows.has(hour)) windows.set(hour, new Map());
      const window = windows.get(hour);
      if (!window.has(product)) window.set(product, { count: 0, exhausted: 0 });
      const counts = window.get(product);
      if (counts.count >= MAX) return;
      counts.count++;
      if (exhausted) counts.exhausted++;
    },
    snapshot(product) {
      const observedAt = now();
      const hour = Math.floor(observedAt / HOUR_MS);
      prune(hour);
      const current = windows.get(hour)?.get(product);
      if (!current || current.count < MIN) return null;
      const prior = [];
      for (let age = 24; age <= HOUR_HISTORY; age += 24) {
        const row = windows.get(hour - age)?.get(product);
        if (row && row.count >= MIN) prior.push(row.exhausted / row.count);
      }
      if (prior.length < 2) return null;
      const exhaustedRate = current.exhausted / current.count;
      const ordered = [...prior].sort((a, b) => a - b);
      const mid = Math.floor(ordered.length / 2);
      const baselineExhaustedRate = ordered.length % 2 ? ordered[mid] : (ordered[mid - 1] + ordered[mid]) / 2;
      return { id: 12, observedAt, samples: current.count, stats: {
        exhaustedRate, baselineExhaustedRate,
        repeatedPeak: exhaustedRate >= PEAK_RATE && prior.filter(rate => rate >= PEAK_RATE).length >= 2,
      } };
    },
  };
}

export const fallbackHeadroomShadow = createFallbackHeadroomShadow();
