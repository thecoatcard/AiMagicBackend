const PCM_BYTES_PER_MS = 32;
const WINDOW = 15 * 60_000;
const MIN = 30;
const MAX = 100_000;

export function dictationLimitSample({ product, operation, inBytes, wasOpen, confirmed, reason }) {
  if (!wasOpen || !confirmed || !['flow', 'dictation'].includes(product) || operation !== product + '_live' ||
      !Number.isSafeInteger(inBytes) || inBytes < PCM_BYTES_PER_MS || inBytes % 2 !== 0) return null;
  const limit = reason === 'idle_timeout' || reason === 'max_duration';
  if (!limit && reason !== 'client_close' && reason !== 'upstream_closed') return null;
  const duration = Math.floor(inBytes / PCM_BYTES_PER_MS);
  const bucket = duration >= 15000 ? 'long' : duration <= 5000 ? 'short' : null;
  return bucket ? { product, bucket, limit } : null;
}

export function createDictationLimitShadow({ now = Date.now } = {}) {
  const rows = new Map();
  return {
    observe(sample) {
      if (!sample || !['flow', 'dictation'].includes(sample.product) ||
          !['short', 'long'].includes(sample.bucket) || typeof sample.limit !== 'boolean') return;
      const w = Math.floor(now() / WINDOW);
      for (const key of rows.keys()) if (key < w - 1 || key > w) rows.delete(key);
      if (!rows.has(w)) rows.set(w, new Map());
      const row = rows.get(w);
      if (!row.has(sample.product)) row.set(sample.product, { short: 0, shortLimit: 0, long: 0, longLimit: 0 });
      const c = row.get(sample.product);
      if (c[sample.bucket] >= MAX) return;
      c[sample.bucket]++;
      if (sample.limit) c[sample.bucket + 'Limit']++;
    },
    snapshot(product) {
      const observedAt = now(), w = Math.floor(observedAt / WINDOW);
      const c = { short: 0, long: 0, shortLimit: 0, longLimit: 0 };
      for (const slot of [w - 1, w]) {
        const row = rows.get(slot)?.get(product);
        if (row) for (const key of Object.keys(c)) c[key] += row[key];
      }
      const samples = Math.min(c.short, c.long);
      if (samples < MIN) return null;
      return { id: 21, observedAt, samples, stats: { longLimitRate: c.longLimit / c.long, shortLimitRate: c.shortLimit / c.short } };
    },
  };
}

export const dictationLimitShadow = createDictationLimitShadow();
