const BUCKET = 5 * 60_000;
const HORIZON_BUCKETS = 12;
const MIN = 30;
const MAX = 100_000;
const FRESH = 10 * 60_000;

export function measuredProviderReachability(result) {
  if (result?.status === 'SUCCEEDED' || result?.retryReason === 'empty_text') return 'reachable';
  const status = result?.providerStatus;
  if (!Number.isInteger(status) || status < 200 || status > 599) return null;
  return status >= 500 ? 'server_error' : 'reachable';
}

export function createDependencyIsolationShadow({ now = Date.now } = {}) {
  const bins = new Map();
  let healthAt = null, providerAt = null;
  function current(t) {
    const key = Math.floor(t / BUCKET);
    for (const w of bins.keys()) if (w <= key - HORIZON_BUCKETS || w > key) bins.delete(w);
    if (!bins.has(key)) bins.set(key, { checks: 0, redisBad: 0, mongoBad: 0, replies: 0, providerBad: 0, lastCheck: null });
    return bins.get(key);
  }
  return {
    health(redisStatus, mongoStatus) {
      if (!['ok', 'error'].includes(redisStatus) || !['ok', 'error'].includes(mongoStatus)) return;
      const t = now(), row = current(t);
      // Existing health consumers may poll at different rates. Limit a burst from dominating.
      if (row.checks >= MAX || (row.lastCheck !== null && t - row.lastCheck < 10000)) return;
      healthAt = t;
      row.lastCheck = t;
      row.checks++;
      if (redisStatus === 'error') row.redisBad++;
      if (mongoStatus === 'error') row.mongoBad++;
    },
    provider(result) {
      const observed = measuredProviderReachability(result);
      if (!observed) return;
      const t = now(), row = current(t);
      if (row.replies >= MAX) return;
      providerAt = t;
      row.replies++;
      if (observed === 'server_error') row.providerBad++;
    },
    snapshot() {
      const observedAt = now(), key = Math.floor(observedAt / BUCKET);
      if (healthAt === null || providerAt === null || observedAt - healthAt > FRESH || observedAt - providerAt > FRESH) return null;
      const totals = { checks: 0, redisBad: 0, mongoBad: 0, replies: 0, providerBad: 0 };
      for (const [slot, value] of bins) if (slot > key - HORIZON_BUCKETS && slot <= key) {
        for (const k of Object.keys(totals)) totals[k] += value[k];
      }
      const samples = Math.min(totals.checks, totals.replies);
      if (samples < MIN) return null;
      return { id: 30, observedAt, samples, stats: {
        redisUnavailableRate: totals.redisBad / totals.checks, mongoUnavailableRate: totals.mongoBad / totals.checks,
        upstreamUnavailableRate: totals.providerBad / totals.replies,
      } };
    },
  };
}

export const dependencyIsolationShadow = createDependencyIsolationShadow();
