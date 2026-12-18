import { Registry, Counter, Histogram, Gauge, collectDefaultMetrics } from 'prom-client';

export const registry = new Registry();

// Collect default Node.js metrics (heap, CPU, event loop lag, etc.)
collectDefaultMetrics({ register: registry });

// ─── Request metrics ────────────────────────────────────────────────────────

export const requestsTotal = new Counter({
  name: 'gemini_requests_total',
  help: 'Total number of generation requests',
  labelNames: ['model', 'status'],
  registers: [registry],
});

export const requestDuration = new Histogram({
  name: 'gemini_request_duration_ms',
  help: 'End-to-end request duration in milliseconds',
  labelNames: ['model'],
  buckets: [100, 250, 500, 1000, 2000, 3000, 5000, 10000, 20000],
  registers: [registry],
});

export const retriesTotal = new Counter({
  name: 'gemini_retries_total',
  help: 'Total retry attempts across all requests',
  labelNames: ['model'],
  registers: [registry],
});

// ─── Key metrics ─────────────────────────────────────────────────────────────

export const keyCooldownsTotal = new Counter({
  name: 'gemini_key_cooldowns_total',
  help: 'Total number of times a key was put into cooldown (429)',
  registers: [registry],
});

export const activeKeysGauge = new Gauge({
  name: 'gemini_active_keys',
  help: 'Number of API keys currently in the active pool',
  registers: [registry],
});

export const cooldownKeysGauge = new Gauge({
  name: 'gemini_cooldown_keys',
  help: 'Number of API keys currently in cooldown',
  registers: [registry],
});

// ─── Model metrics ───────────────────────────────────────────────────────────

export const disabledKeysGauge = new Gauge({
  name: 'gemini_disabled_keys',
  help: 'Number of API keys disabled in the legacy pool',
  registers: [registry],
});

export function sampleCredentialPoolCounts({ active, cooldown, disabled }) {
  activeKeysGauge.set(active);
  cooldownKeysGauge.set(cooldown);
  disabledKeysGauge.set(disabled);
}

export const model503Total = new Counter({
  name: 'gemini_model_503_total',
  help: 'Total 503 (overload) responses per model',
  labelNames: ['model'],
  registers: [registry],
});

export const modelTimeoutsTotal = new Counter({
  name: 'gemini_model_timeouts_total',
  help: 'Total timeout errors per model',
  labelNames: ['model'],
  registers: [registry],
});

// ─── Queue metrics ────────────────────────────────────────────────────────────

export const queueSizeGauge = new Gauge({
  name: 'gemini_queue_size',
  help: 'Number of jobs in each queue state',
  labelNames: ['state'],
  registers: [registry],
});

export const gatewayPersistBacklogGauge = new Gauge({
  name: 'gateway_persist_backlog',
  help: 'Fast path persist stream entries not yet written to MongoDB (length) and delivered but unacknowledged (pending)',
  labelNames: ['kind'],
  registers: [registry],
});

export function setGatewayPersistBacklogMetrics(backlog) {
  for (const kind of ['length', 'pending']) {
    if (backlog[kind] === null) gatewayPersistBacklogGauge.remove({ kind });
    else gatewayPersistBacklogGauge.set({ kind }, backlog[kind]);
  }
}

export const workerActiveGauge = new Gauge({
  name: 'gemini_worker_active_jobs',
  help: 'Number of jobs currently being processed by workers',
  registers: [registry],
});

export const queueWaitDuration = new Histogram({
  name: 'gemini_queue_wait_ms',
  help: 'Time from queue submission to first processing start, excluding retries',
  buckets: [100, 500, 1000, 2500, 5000, 10000, 30000, 60000],
  registers: [registry],
});

// ─── Hivemind metrics ────────────────────────────────────────────────────────

export const hivemindEmbeddingsTotal = new Counter({
  name: 'hivemind_embeddings_total',
  help: 'Total embedding API calls made for hivemind (hidden cost from user perspective)',
  labelNames: ['operation', 'status'], // operation: retrieve|store, status: success|failure|timeout
  registers: [registry],
});

/**
 * Aggregate all label sets before computing the average and approximate P95.
 * Latency histograms are in milliseconds. A null P95 means there is no finite
 * bucket covering that quantile (including empty histograms).
 */
export async function getMetricSummary(histogramName) {
  const metrics = await registry.getMetricsAsJSON();
  const h = metrics.find(m => m.name === histogramName);
  if (!h || !h.values) return null;

  let sum = 0;
  let count = 0;
  const bucketCounts = new Map();
  for (const sample of h.values) {
    if (sample.metricName === `${histogramName}_sum`) sum += sample.value;
    else if (sample.metricName === `${histogramName}_count`) count += sample.value;
    else if (sample.metricName === `${histogramName}_bucket` && Number.isFinite(sample.labels.le)) {
      const upperBound = sample.labels.le;
      bucketCounts.set(upperBound, (bucketCounts.get(upperBound) ?? 0) + sample.value);
    }
  }

  const finiteBuckets = [...bucketCounts].sort(([a], [b]) => a - b);
  const p95 = count > 0 ? (finiteBuckets.find(([, cumulative]) => cumulative >= count * 0.95)?.[0] ?? null) : null;
  return { avg: count > 0 ? Math.round(sum / count) : 0, p95, count };
}
