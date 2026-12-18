import { describe, it, expect, vi, beforeEach } from 'vitest';
import { healthRoutes } from '../../src/routes/health.js';
import { createMockRedis } from '../helpers/mocks.js';

const mockRedis = createMockRedis();
vi.mock('../../src/redis/client.js', () => ({ getRedis: () => mockRedis }));
const mockMongo = vi.hoisted(() => ({ command: vi.fn() }));
vi.mock('../../src/db/client.js', () => ({ getDb: async () => mockMongo }));

const { systemConfig } = vi.hoisted(() => ({ systemConfig: vi.fn() }));
vi.mock('../../src/redis/systemConfig.js', () => ({
  getAllSystemConfig: systemConfig,
  getFailureRateCount: async () => 0,
}));
vi.mock('../../src/redis/keyPool.js', () => ({ getPoolStats: async () => ({ active: 0, cooldown: 0, disabled: 0, total: 0 }) }));
vi.mock('../../src/queue/index.js', () => ({
  getQueue: () => ({ getJobCounts: async () => ({ active: 0, waiting: 0, completed: 0, failed: 0, delayed: 0, paused: 0 }) }),
}));

import { healthRoutes } from '../../src/routes/health.js';
import { adminHealthRoutes } from '../../src/routes/admin/health.js';
import { activeKeysGauge, cooldownKeysGauge, disabledKeysGauge, sampleCredentialPoolCounts } from '../../src/metrics/index.js';

it('keeps disabled and cooldown metrics separate across an admin health read', async () => {
  sampleCredentialPoolCounts({ active: 4, cooldown: 2, disabled: 3 });
  const route = { get: vi.fn() };
  systemConfig.mockResolvedValueOnce({});
  await adminHealthRoutes(route, { probeTimeoutMs: 25 });
  const result = await route.get.mock.calls[0][1]();
  expect(result.key_pool).toMatchObject({ active: 0, cooldown: 0, disabled: 0 });
  const metrics = await Promise.all([activeKeysGauge.get(), cooldownKeysGauge.get(), disabledKeysGauge.get()]);
  expect(metrics.map(metric => metric.values[0].value)).toEqual([4, 2, 3]);
});

it('does not present unknown admin configuration as disabled settings', async () => {
  const route = { get: vi.fn() };
  systemConfig.mockRejectedValueOnce(new Error('fixture config unreachable'));
  await adminHealthRoutes(route, { probeTimeoutMs: 25 });
  const result = await route.get.mock.calls[0][1]();
  expect(result).toMatchObject({ pulse: 'degraded', failure_rate: { alert_threshold: null }, system_config: {
    status: 'unavailable', maintenance_mode: null, generation_enabled: null,
    registration_enabled: null, default_per_min: null,
  } });
});

describe('healthRoutes', () => {
  let fastify;

  beforeEach(() => {
    vi.clearAllMocks();
    mockRedis.ping.mockResolvedValue('PONG');
    mockMongo.command.mockResolvedValue({ ok: 1 });
    fastify = {
      get: vi.fn(),
      post: vi.fn(),
    };
    healthRoutes(fastify, { probeTimeoutMs: 25 });
  });

  it('should register GET /health route', () => {
    expect(fastify.get).toHaveBeenCalledWith('/health', expect.any(Function));
  });

  it('should register GET /health/deep route', () => {
    expect(fastify.get).toHaveBeenCalledWith('/health/deep', expect.any(Function));
  });

  it('/health handler should return ok', async () => {
    const handler = fastify.get.mock.calls[0][1];
    const result = await handler();
    expect(result).toEqual({ status: 'ok' });
  });

  it('feeds the existing deep probes into the observer without changing outage status', async () => {
    const dependencyShadow = { health: vi.fn(() => { throw new Error('fixture telemetry failed'); }) };
    const route = { get: vi.fn() };
    await healthRoutes(route, { probeTimeoutMs: 25, dependencyShadow });
    mockRedis.ping.mockRejectedValueOnce(new Error('fixture redis offline'));
    const reply = { status: vi.fn().mockReturnThis() };
    expect(await route.get.mock.calls[1][1]({}, reply)).toEqual({ status: 'degraded', redis: 'error', mongo: 'ok' });
    expect(dependencyShadow.health).toHaveBeenCalledExactlyOnceWith('error', 'ok');
    expect(reply.status).toHaveBeenCalledWith(503);
  });

  it('/health/deep should return ok when MongoDB and Redis are up', async () => {
    const handler = fastify.get.mock.calls[1][1];
    mockRedis.ping.mockResolvedValue('PONG');
    const reply = { status: vi.fn().mockReturnThis() };
    const result = await handler({}, reply);
    expect(reply.status).toHaveBeenCalledWith(200);
    expect(result).toEqual({ status: 'ok', redis: 'ok', mongo: 'ok' });
  });

  it('/health/deep does not report an unexpected Redis ping reply as healthy', async () => {
    const handler = fastify.get.mock.calls[1][1];
    mockRedis.ping.mockResolvedValueOnce('unexpected');
    const reply = { status: vi.fn().mockReturnThis() };
    const result = await handler({}, reply);
    expect(reply.status).toHaveBeenCalledWith(503);
    expect(result).toEqual({ status: 'degraded', redis: 'error', mongo: 'ok' });
  });

  it('returns the completed probe if a different dependency never settles', async () => {
    const handler = fastify.get.mock.calls[1][1];
    mockRedis.ping.mockImplementationOnce(() => new Promise(() => {}));
    const reply = { status: vi.fn().mockReturnThis() };
    await expect(handler({}, reply)).resolves.toEqual({ status: 'degraded', redis: 'error', mongo: 'ok' });
    expect(reply.status).toHaveBeenCalledWith(503);
  });

  it('shares a hung Redis check across callers and starts a new check once it settles', async () => {
    const handler = fastify.get.mock.calls[1][1];
    const reply = () => ({ status: vi.fn().mockReturnThis() });
    let finishPing;
    mockRedis.ping.mockReturnValueOnce(new Promise(resolve => { finishPing = resolve; }));
    const outcomes = await Promise.all([handler({}, reply()), handler({}, reply())]);
    expect(outcomes).toEqual([
      { status: 'degraded', redis: 'error', mongo: 'ok' },
      { status: 'degraded', redis: 'error', mongo: 'ok' },
    ]);
    expect(mockRedis.ping).toHaveBeenCalledOnce();
    expect(mockMongo.command).toHaveBeenCalledOnce();
    await expect(handler({}, reply())).resolves.toEqual({ status: 'degraded', redis: 'error', mongo: 'ok' });
    expect(mockRedis.ping).toHaveBeenCalledOnce();
    expect(mockMongo.command).toHaveBeenCalledTimes(2);
    finishPing('PONG');
    await Promise.resolve();
    await Promise.resolve();
    await expect(handler({}, reply())).resolves.toEqual({ status: 'ok', redis: 'ok', mongo: 'ok' });
    expect(mockRedis.ping).toHaveBeenCalledTimes(2);
  });

  it('/health/deep should return degraded when Redis is down', async () => {
    const handler = fastify.get.mock.calls[1][1];
    mockRedis.ping.mockRejectedValue(new Error('connection refused'));
    const reply = { status: vi.fn().mockReturnThis() };
    const result = await handler({}, reply);
    expect(reply.status).toHaveBeenCalledWith(503);
    expect(result).toEqual({ status: 'degraded', redis: 'error', mongo: 'ok' });
  });

  it('/health/deep should return degraded when MongoDB is down', async () => {
    const handler = fastify.get.mock.calls[1][1];
    mockMongo.command.mockRejectedValue(new Error('connection refused'));
    const reply = { status: vi.fn().mockReturnThis() };
    const result = await handler({}, reply);
    expect(reply.status).toHaveBeenCalledWith(503);
    expect(result).toEqual({ status: 'degraded', redis: 'ok', mongo: 'error' });
  });
});
