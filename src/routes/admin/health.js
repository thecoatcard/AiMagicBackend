import { getDb } from '../../db/client.js';
import { groupGatewayRequests } from '../../db/gatewayUsageAggregation.js';
import { getRedis } from '../../redis/client.js';
import { getPoolStats } from '../../redis/keyPool.js';
import { getQueue } from '../../queue/index.js';
import { getAllSystemConfig, getFailureRateCount } from '../../redis/systemConfig.js';
import { getMetricSummary, queueSizeGauge, workerActiveGauge } from '../../metrics/index.js';
import { config as nodeConfig } from '../../config.js';
import { settleHealthProbes } from '../health.js';

export async function adminHealthRoutes(fastify, { probeTimeoutMs } = {}) {
  // ── GET /v1/admin/health — full system health snapshot ─────────────────────
  fastify.get('/v1/admin/health', async (request) => {
    const now = new Date();
    const includeGatewayFailures = request?.user?.role === 'owner';
    const [
      mongoResult, 
      redisResult, 
      poolResult, 
      queueResult, 
      configResult, 
      failureResult,
      gatewayFailureResult,
      queueWaitSummary,
      genLatencySummary
    ] = await settleHealthProbes([
      checkMongo,
      checkRedis,
      getPoolStats,
      checkQueue,
      getAllSystemConfig,
      () => getFailureRateCount(5),
      () => includeGatewayFailures ? countGatewayFailures(now) : null,
      () => getMetricSummary('gemini_queue_wait_ms'),
      () => getMetricSummary('gemini_request_duration_ms'),
    ], probeTimeoutMs);

    const configAvailable = configResult.status === 'fulfilled' && configResult.value && typeof configResult.value === 'object';
    const cfg = configAvailable ? configResult.value : {};
    const failCount = measuredCount(failureResult);
    const gatewayFailCount = measuredCount(gatewayFailureResult);
    const threshold = configAvailable ? (parseInt(cfg.alert_failure_threshold, 10) || 10) : null;
    const queueAvailable = validCounts(queueResult, queueStates);
    const poolAvailable = validCounts(poolResult, ['active', 'cooldown', 'disabled', 'total']);
    const activeJobs = queueAvailable ? queueResult.value.active : 0;
    const concurrency = nodeConfig.workerConcurrency || 1;
    const probeStatus = {
      mongo: dependencyStatus(mongoResult),
      redis: dependencyStatus(redisResult),
      key_pool: poolAvailable ? 'healthy' : 'unknown',
      queue: queueAvailable ? 'healthy' : 'unknown',
      system_config: configAvailable ? 'healthy' : 'unknown',
      failure_rate: failCount !== null ? 'healthy' : 'unknown',
      ...(includeGatewayFailures && { gateway_failure_rate: gatewayFailCount !== null ? 'healthy' : 'unknown' }),
    };

    // --- Sync Gauges for Real-time Monitoring ---
    if (queueAvailable) {
      const q = queueResult.value;
      queueSizeGauge.set({ state: 'waiting' }, q.waiting);
      queueSizeGauge.set({ state: 'active' }, q.active);
      queueSizeGauge.set({ state: 'completed' }, q.completed);
      queueSizeGauge.set({ state: 'failed' }, q.failed);
      queueSizeGauge.set({ state: 'delayed' }, q.delayed);
      workerActiveGauge.set(q.active);
    }
    // --------------------------------------------

    // Determine System Pulse
    let pulse = 'healthy';
    // The legacy buckets and persisted gateway outcomes are independent signals, not an additive count.
    const exceeds = (multiple) => threshold !== null && [failCount, gatewayFailCount]
      .some(count => count !== null && count > threshold * multiple);
    if (exceeds(2)) pulse = 'critical';
    else if (exceeds(1) || (activeJobs / concurrency) > 0.9
      || Object.values(probeStatus).some((status) => status !== 'healthy')) pulse = 'degraded';

    return {
      timestamp:     now.toISOString(),
      pulse,
      probe_status:  probeStatus,
      ...(queueAvailable ? { load_pct: Math.min(100, Math.round((activeJobs / concurrency) * 100)) } : {}),
      mongo:         settle(mongoResult),
      redis:         settle(redisResult),
      key_pool:      poolAvailable ? poolResult.value : unavailable(),
      queue:         queueAvailable ? queueResult.value : unavailable(),
      latency: {
        queue_wait:  settle(queueWaitSummary),
        generation: settle(genLatencySummary)
      },
      failure_rate:  {
        last_5_min:           failCount,
        alert_threshold:      threshold,
      },
      ...(includeGatewayFailures && {
        gateway_failure_rate: { last_5_min: gatewayFailCount, alert_threshold: threshold, source: 'durably_recorded' },
      }),
      system_config: !configAvailable ? {
        status: 'unavailable', maintenance_mode: null, generation_enabled: null,
        registration_enabled: null, default_per_min: null, worker_concurrency: concurrency,
      } : {
        maintenance_mode:     cfg.maintenance_mode    === '1',
        generation_enabled:   cfg.generation_enabled  === '1',
        registration_enabled: cfg.registration_enabled === '1',
        default_per_min:      parseInt(cfg.default_per_min, 10) || 60,
        worker_concurrency:   concurrency,
      },
    };
  });
}

// ─── helpers ─────────────────────────────────────────────────────────────────

const queueStates = ['waiting', 'active', 'completed', 'failed', 'delayed', 'paused'];
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

function measuredCount(result) {
  return result.status === 'fulfilled' && isCount(result.value) ? result.value : null;
}

async function countGatewayFailures(now) {
  const db = await getDb();
  // Keep this as an indexed time-slice only. Queued/in-flight outcomes are not available yet.
  const [result] = await db.collection('gateway_usage_events').aggregate([
    { $match: { occurred_at: { $gte: new Date(now.getTime() - 5 * 60 * 1000), $lt: now } } },
    ...groupGatewayRequests(),
    { $match: { status: 'FAILED' } },
    { $count: 'failed' },
  ], { maxTimeMS: 1500, readConcern: { level: 'majority' } }).toArray();
  return result === undefined ? 0 : result.failed;
}

function unavailable() {
  return { status: 'error', error: 'Probe unavailable' };
}

function validCounts(result, fields) {
  return result.status === 'fulfilled' && fields.every((field) => isCount(result.value?.[field]));
}

function dependencyStatus(result) {
  if (result.status !== 'fulfilled') return 'unknown';
  return result.value?.status === 'up' ? 'healthy' : 'unhealthy';
}

function settle(result) {
  return result.status === 'fulfilled' ? result.value : unavailable();
}

async function checkQueue() {
  return getQueue().getJobCounts(...queueStates);
}

async function checkMongo() {
  const db = await getDb();
  const [ping, userCount, ticketCount] = await Promise.all([
    db.command({ ping: 1 }),
    db.collection('users').estimatedDocumentCount(),
    db.collection('tickets').estimatedDocumentCount(),
  ]);
  return {
    status:       ping.ok === 1 ? 'up' : 'degraded',
    user_count:   userCount,
    ticket_count: ticketCount,
  };
}

async function checkRedis() {
  const redis = getRedis();
  const start = Date.now();
  const ping = await redis.ping();
  if (ping !== 'PONG') return { status: 'degraded' };
  const latencyMs = Date.now() - start;

  const info = await redis.info('memory');
  const memMatch  = info.match(/used_memory_human:([^\r\n]+)/);
  const peakMatch = info.match(/used_memory_peak_human:([^\r\n]+)/);

  return {
    status:           'up',
    latency_ms:       latencyMs,
    used_memory:      memMatch  ? memMatch[1].trim()  : null,
    peak_memory:      peakMatch ? peakMatch[1].trim() : null,
  };
}
