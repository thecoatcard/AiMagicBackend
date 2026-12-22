import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { aggregate } from '../helpers/gatewayUsageFixture.js';

vi.mock('../../src/db/client.js', () => ({ getDb: vi.fn() }));
vi.mock('../../src/redis/client.js', () => ({ getRedis: vi.fn() }));
vi.mock('../../src/redis/keyPool.js', () => ({ getPoolStats: vi.fn() }));
vi.mock('../../src/queue/index.js', () => ({ getQueue: vi.fn() }));
vi.mock('../../src/redis/systemConfig.js', () => ({ getAllSystemConfig: vi.fn(), getFailureRateCount: vi.fn() }));
vi.mock('../../src/config.js', () => ({ config: { workerConcurrency: 4 } }));
vi.mock('../../src/metrics/index.js', () => ({
  getMetricSummary: vi.fn(async () => null),
  activeKeysGauge: { set: vi.fn() },
  cooldownKeysGauge: { set: vi.fn() },
  queueSizeGauge: { set: vi.fn() },
  workerActiveGauge: { set: vi.fn() },
}));

import { getDb } from '../../src/db/client.js';
import { getRedis } from '../../src/redis/client.js';
import { getPoolStats } from '../../src/redis/keyPool.js';
import { getQueue } from '../../src/queue/index.js';
import { getAllSystemConfig, getFailureRateCount } from '../../src/redis/systemConfig.js';
import { getMetricSummary } from '../../src/metrics/index.js';
import { adminHealthRoutes } from '../../src/routes/admin/health.js';

let app;
let mongoPing;
let redisPing;
let queueCounts;
let gatewayFailures;
let role;
const zeroQueue = { waiting: 0, active: 0, completed: 0, failed: 0, delayed: 0, paused: 0 };
const noPoolActivity = { active: 0, cooldown: 0, disabled: 0, total: 0 };
const hiddenException = 'internal fixture exception should not be in the response';

beforeEach(async () => {
  vi.resetAllMocks();
  mongoPing = vi.fn(async () => ({ ok: 1 }));
  redisPing = vi.fn(async () => 'PONG');
  queueCounts = vi.fn(async () => ({ ...zeroQueue }));
  role = 'owner';
  gatewayFailures = vi.fn(() => ({ toArray: async () => [] }));
  getDb.mockResolvedValue({ command: mongoPing, collection: name => name === 'gateway_usage_events'
    ? { aggregate: gatewayFailures }
    : { estimatedDocumentCount: async () => 0 } });
  getRedis.mockReturnValue({ ping: redisPing, info: async () => 'used_memory_human:0B' });
  getPoolStats.mockResolvedValue(noPoolActivity);
  getQueue.mockReturnValue({ getJobCounts: queueCounts });
  getAllSystemConfig.mockResolvedValue({ alert_failure_threshold: '7', generation_enabled: '1' });
  getFailureRateCount.mockResolvedValue(0);
  getMetricSummary.mockResolvedValue(null);
  app = Fastify();
  app.addHook('onRequest', async request => { request.user = { role }; });
  await app.register(adminHealthRoutes);
});

afterEach(async () => app.close());

async function snapshot() {
  const res = await app.inject('/v1/admin/health');
  expect(res.statusCode).toBe(200);
  expect(res.body).not.toContain(hiddenException);
  return res.json();
}

describe('admin health operational snapshot', () => {
  it('returns healthy for known working probes with no jobs or failures', async () => {
    const data = await snapshot();
    expect(data).toMatchObject({
      pulse: 'healthy',
      queue: zeroQueue,
      load_pct: 0,
      failure_rate: { last_5_min: 0, alert_threshold: 7 },
      probe_status: { mongo: 'healthy', redis: 'healthy', queue: 'healthy', key_pool: 'healthy', system_config: 'healthy', failure_rate: 'healthy' },
    });
    expect(getFailureRateCount).toHaveBeenCalledExactlyOnceWith(5);
    expect(queueCounts).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['mongo', () => mongoPing.mockRejectedValue(new Error(hiddenException))],
    ['redis', () => getRedis.mockImplementation(() => { throw new Error(hiddenException); })],
    ['key_pool', () => getPoolStats.mockRejectedValue(new Error(hiddenException))],
    ['queue', () => queueCounts.mockRejectedValue(new Error(hiddenException))],
    ['queue', () => getQueue.mockImplementation(() => { throw new Error(hiddenException); })],
    ['queue', () => queueCounts.mockResolvedValue({ active: 0 })],
    ['system_config', () => getAllSystemConfig.mockRejectedValue(new Error(hiddenException))],
    ['failure_rate', () => getFailureRateCount.mockRejectedValue(new Error(hiddenException))],
  ])('degrades over an unavailable %s probe', async (probe, fail) => {
    fail();
    const data = await snapshot();
    expect(data.pulse).toBe('degraded');
    expect(data.probe_status[probe]).toBe('unknown');
    if (probe === 'failure_rate') expect(data.failure_rate.last_5_min).toBeNull();
    if (probe === 'system_config') expect(data.failure_rate.alert_threshold).toBeNull();
    if (probe === 'queue') {
      expect(data.queue).toEqual({ status: 'error', error: 'Probe unavailable' });
      expect(data).not.toHaveProperty('load_pct');
    }
  });

  it.each([
    ['mongo', () => mongoPing.mockResolvedValue({ ok: 0 })],
    ['redis', () => redisPing.mockResolvedValue('not PONG')],
  ])('degrades over a known non-up %s dependency', async (probe, degrade) => {
    degrade();
    const data = await snapshot();
    expect(data.pulse).toBe('degraded');
    expect(data.probe_status[probe]).toBe('unhealthy');
    expect(data[probe].status).toBe('degraded');
  });

  it.each([[7, 'healthy'], [8, 'degraded'], [14, 'degraded'], [15, 'critical']])(
    'keeps strict legacy threshold boundaries at %d failures',
    async (count, pulse) => {
      getFailureRateCount.mockResolvedValue(count);
      const data = await snapshot();
      expect(data.pulse).toBe(pulse);
    }
  );

  it('keeps a known critical failure count even when an independent probe is unknown', async () => {
    getFailureRateCount.mockResolvedValue(15);
    getPoolStats.mockRejectedValue(new Error(hiddenException));
    expect((await snapshot()).pulse).toBe('critical');
  });

  it('restores actual queue load when the queue probe recovers without masking real zero', async () => {
    queueCounts.mockRejectedValueOnce(new Error(hiddenException));
    expect(await snapshot()).not.toHaveProperty('load_pct');
    queueCounts.mockResolvedValueOnce({ ...zeroQueue, active: 2, waiting: 3 });
    expect(await snapshot()).toMatchObject({ load_pct: 50, queue: { active: 2, waiting: 3 } });
    expect(await snapshot()).toMatchObject({ load_pct: 0, queue: zeroQueue });
  });


  it('groups only persisted gateway failures in the exact five-minute window as one logical outcome each', async () => {
    const now = Date.parse('2026-11-30T15:10:00.000Z');
    const cutoff = now - 5 * 60_000;
    const event = (request_id, occurred, status, extra = {}) => ({
      request_id, occurred_at: new Date(occurred), status, product: 'flow', operation: 'flow_live',
      account_email: 'synthetic@example.test', ...extra,
    });
    const rows = [
      event('at-lower-bound', cutoff, 'FAILED'),
      event('before-lower-bound', cutoff - 1, 'FAILED'),
      event('at-upper-bound', now, 'FAILED'),
      event('after-upper-bound', now + 1, 'FAILED'),
      event('twice-on-ledger', now - 1000, 'FAILED'),
      event('twice-on-ledger', now - 999, 'FAILED'),
      event('recovered', now - 1000, 'FAILED', { retry_planned: true }),
      event('recovered', now - 900, 'SUCCEEDED'),
      event('retry-planned', now - 1, 'FAILED', { retry_planned: true }),
      event('cancelled', now - 1, 'CANCELLED'),
      event('unresolved', now - 1, 'UNRESOLVED'),
    ];
    gatewayFailures.mockImplementationOnce(pipeline => ({ toArray: async () => aggregate(rows, pipeline) }));
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    try {
      const data = await snapshot();
      expect(data.gateway_failure_rate).toEqual({ last_5_min: 2, alert_threshold: 7, source: 'durably_recorded' });
      expect(data.failure_rate.last_5_min).toBe(0);
      expect(data.pulse).toBe('healthy');
      expect(data.probe_status.gateway_failure_rate).toBe('healthy');
      expect(gatewayFailures).toHaveBeenCalledExactlyOnceWith(expect.arrayContaining([
        { $match: { occurred_at: { $gte: new Date(cutoff), $lt: new Date(now) } } },
      ]), { maxTimeMS: 1500, readConcern: { level: 'majority' } });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([[7, 'healthy'], [8, 'degraded'], [14, 'degraded'], [15, 'critical']])(
    'responds to %d gateway-only terminal failures independently of legacy',
    async (failed, pulse) => {
      gatewayFailures.mockReturnValueOnce({ toArray: async () => [{ failed }] });
      const data = await snapshot();
      expect(data.pulse).toBe(pulse);
      expect(data.gateway_failure_rate.last_5_min).toBe(failed);
      expect(data.failure_rate.last_5_min).toBe(0);
    },
  );

  it('does not add separately measured legacy and gateway counts', async () => {
    getFailureRateCount.mockResolvedValue(7);
    gatewayFailures.mockReturnValueOnce({ toArray: async () => [{ failed: 7 }] });
    expect((await snapshot()).pulse).toBe('healthy');
  });

  it('distinguishes unknown gateway query from measured zero and retains known legacy critical', async () => {
    const none = await snapshot();
    expect(none.gateway_failure_rate.last_5_min).toBe(0);
    expect(none.pulse).toBe('healthy');
    const failQuery = () => gatewayFailures.mockReturnValueOnce({
      toArray: async () => { throw new Error(hiddenException); },
    });
    failQuery();
    const unknown = await snapshot();
    expect(unknown.gateway_failure_rate.last_5_min).toBeNull();
    expect(unknown.probe_status.gateway_failure_rate).toBe('unknown');
    expect(unknown.pulse).toBe('degraded');

    failQuery();
    getFailureRateCount.mockResolvedValue(15);
    expect((await snapshot()).pulse).toBe('critical');
  });

  it('preserves existing non-owner admin health without querying or exposing the owner gateway probe', async () => {
    role = 'admin';
    const data = await snapshot();
    expect(data.pulse).toBe('healthy');
    expect(data).not.toHaveProperty('gateway_failure_rate');
    expect(data.probe_status).not.toHaveProperty('gateway_failure_rate');
    expect(gatewayFailures).not.toHaveBeenCalled();
  });

  it('degrades on known queue saturation and leaves latency samples informational', async () => {
    getMetricSummary.mockRejectedValue(new Error(hiddenException));
    expect((await snapshot()).pulse).toBe('healthy');
    queueCounts.mockResolvedValue({ ...zeroQueue, active: 4 });
    expect(await snapshot()).toMatchObject({ pulse: 'degraded', load_pct: 100 });
  });
});

