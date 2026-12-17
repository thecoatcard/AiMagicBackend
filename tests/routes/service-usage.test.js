import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';

vi.mock('../../src/db/client.js', () => ({ getDb: vi.fn() }));
vi.mock('../../src/db/users.js', () => ({ getUser: vi.fn() }));
vi.mock('../../src/middleware/rateLimiter.js', () => ({ getDailyUsage: vi.fn() }));
vi.mock('../../src/redis/systemConfig.js', () => ({ getPlanDailyLimit: vi.fn(), getGatewayTokenLimits: vi.fn(async () => null) }));

import { getDb } from '../../src/db/client.js';
import { getUser } from '../../src/db/users.js';
import { getDailyUsage } from '../../src/middleware/rateLimiter.js';
import { getPlanDailyLimit } from '../../src/redis/systemConfig.js';
import { analyticsRoutes } from '../../src/routes/analytics.js';

let app;
let gatewayAggregate;
let requestsAggregate;

beforeEach(async () => {
  vi.clearAllMocks();
  gatewayAggregate = vi.fn(() => ({ toArray: async () => [] }));
  requestsAggregate = vi.fn(() => ({ toArray: async () => [] }));
  vi.mocked(getDb).mockResolvedValue({
    collection: (name) => ({
      aggregate: name === 'gateway_usage_events' ? gatewayAggregate : requestsAggregate,
    }),
  });
  vi.mocked(getUser).mockResolvedValue({
    email: 'user@example.com',
    plan: 'free',
    limits: { max_requests_per_day: 25 },
  });
  vi.mocked(getDailyUsage).mockResolvedValue({ used: 7, reset_in_seconds: 3600 });
  vi.mocked(getPlanDailyLimit).mockResolvedValue(25);

  app = Fastify();
  app.addHook('onRequest', async request => {
    request.user = { email: 'user@example.com', role: 'user' };
  });
  await app.register(analyticsRoutes);
});

afterEach(async () => { await app?.close(); });

it('calculates weighted usage and missing latency values from one user-scoped aggregation', async () => {
  requestsAggregate.mockReturnValueOnce({ toArray: async () => [
    { _id: { model: 'a', status: 'success' }, count: 3, retries: 2, samples: 2, latency: 30, maximum: 20 },
    { _id: { model: 'a', status: 'error' }, count: 1, retries: 1, samples: 1, latency: 60, maximum: 60 },
    { _id: { model: 'b', status: 'success' }, count: 1, retries: 0, samples: 0, latency: 0, maximum: null },
  ] });
  const result = await app.inject({ url: '/v1/usage' });
  expect(requestsAggregate).toHaveBeenCalledOnce();
  expect(requestsAggregate.mock.calls[0][0][0]).toEqual({ $match: { user_email: 'user@example.com' } });
  expect(result.json()).toEqual({
    overall: { total_requests: 5, total_retries: 3, avg_latency_ms: 30, max_latency_ms: 60, latency_samples: 3 },
    by_model: [
      { model: 'a', requests: 4, success: 3, avg_latency_ms: 30, latency_samples: 3 },
      { model: 'b', requests: 1, success: 1, avg_latency_ms: 0, latency_samples: 0 },
    ],
    by_status: { success: 4, error: 1 },
    by_requested_modality: { audio: 0, text: 0, unclassified: 5 },
  });
});

describe('GET /v1/usage/services', () => {
  it('returns per-service usage breakdown sorted by today usage alongside daily limit', async () => {
    gatewayAggregate.mockReturnValueOnce({
      toArray: async () => [
        {
          _id: { product: 'flow', operation: 'flow_ask' },
          requests_window: 18,
          requests_today: 6,
          requests_last_hour: 3,
          succeeded: 17,
          failed: 1,
          cancelled: 0,
          observed_tokens: 4500,
          estimated_tokens: 200,
          last_used: new Date('2026-12-03T02:00:00.000Z'),
        },
        {
          _id: { product: 'flow', operation: 'flow_cleanup' },
          requests_window: 12,
          requests_today: 4,
          requests_last_hour: 2,
          succeeded: 12,
          failed: 0,
          cancelled: 0,
          observed_tokens: 1500,
          estimated_tokens: 0,
          last_used: new Date('2026-12-03T02:10:00.000Z'),
        },
        {
          _id: { product: 'web', operation: 'web_chat' },
          requests_window: 5,
          requests_today: 2,
          requests_last_hour: 1,
          succeeded: 5,
          failed: 0,
          cancelled: 0,
          observed_tokens: 900,
          estimated_tokens: 0,
          last_used: new Date('2026-12-03T01:30:00.000Z'),
        },
      ],
    });
    requestsAggregate.mockReturnValueOnce({
      toArray: async () => [{
        _id: null,
        requests_window: 9,
        requests_today: 7,
        requests_last_hour: 2,
        succeeded: 8,
        failed: 1,
        observed_tokens: 3200,
        last_used: new Date('2026-12-03T02:20:00.000Z'),
      }],
    });

    const response = await app.inject({ method: 'GET', url: '/v1/usage/services?days=30' });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.days).toBe(30);
    expect(body.daily_used).toBe(7);
    expect(body.daily_limit).toBe(25);
    expect(body.total_requests_today).toBe(19);
    expect(body.total_requests_window).toBe(44);
    expect(body.services.map(s => s.service)).toEqual(['flow', 'legacy', 'web', 'dictation', 'interview']);

    const flow = body.services[0];
    expect(flow).toMatchObject({
      service: 'flow',
      label: 'AiMagic Flow',
      quota_scope: 'gateway_hourly',
      requests_today: 10,
      requests_last_hour: 5,
      requests_window: 30,
      observed_tokens: 6000,
      estimated_tokens: 200,
      last_used: '2026-12-03T02:10:00.000Z',
    });
    expect(flow.operations).toEqual([
      { operation: 'flow_ask', requests: 18, requests_today: 6 },
      { operation: 'flow_cleanup', requests: 12, requests_today: 4 },
    ]);
    expect(flow.hourly_limit).toEqual({ min_requests: 120, max_requests: 600, tokens: 400000 });
  });

  it('returns 503 when database is unavailable', async () => {
    vi.mocked(getDb).mockRejectedValueOnce(new Error('mongo down'));
    const response = await app.inject({ method: 'GET', url: '/v1/usage/services' });
    expect(response.statusCode).toBe(503);
    expect(response.json().code).toBe('DB_UNAVAILABLE');
  });
});
