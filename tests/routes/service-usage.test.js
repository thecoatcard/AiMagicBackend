import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { aggregate } from '../helpers/gatewayUsageFixture.js';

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
let activeUser;
let validateUsageIdentity;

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

  activeUser = { email: 'user@example.com', role: 'user', accountId: 'a'.repeat(24), installationId: 'fixture-install', product: 'web', sessionVersion: 'v2' };
  validateUsageIdentity = vi.fn(async () => ({ valid: true, ...activeUser, verifiedAccountId: activeUser.accountId }));
  app = Fastify();
  app.addHook('onRequest', async request => {
    request.user = activeUser;
    request.headers.authorization = 'Bearer fixture-token';
  });
  await app.register(analyticsRoutes,{validateUsageIdentity});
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
    expect(body.daily_used).toBeNull();
    expect(body.daily_limit).toBeNull();
    expect(body.total_requests_today).toBe(12);
    expect(body.total_requests_window).toBe(35);
    expect(body.services.map(s => s.service)).toEqual(['flow', 'web', 'dictation', 'interview', 'legacy', 'coatcard']);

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

  it('classifies legacy cancellation separately without changing scoped requests, tokens, or gateway retry totals', async () => {
    const at = new Date(Date.now() - 1_000);
    const legacy = ['success', 'cancelled', 'error', 'empty', 'deadline_exceeded'].map((status, i) => ({
      request_id: 'legacy-' + i, user_email: 'user@example.com', created_at: at, status,
      ...(status === 'success' && { usage_metadata: { totalTokenCount: 7 } }),
    }));
    legacy.push({ ...legacy[1], user_email: 'other@example.com' },
      { ...legacy[1], created_at: new Date(Date.now() - 40 * 86_400_000) });
    const base = { account_email: 'user@example.com', account_id:'a'.repeat(24), usage_scope_version:1, product: 'flow', operation: 'flow_live', occurred_at: at };
    const gateway = [
      { ...base, request_id: 'retried', status: 'FAILED', retry_planned: true, usage: { source: 'observed', total_tokens: 2 } },
      { ...base, request_id: 'retried', status: 'SUCCEEDED', usage: { source: 'observed', total_tokens: 3 } },
      { ...base, request_id: 'cancelled', status: 'CANCELLED' },
    ];
    requestsAggregate.mockImplementationOnce(pipeline => ({ toArray: async () => aggregate(legacy, pipeline) }));
    gatewayAggregate.mockImplementationOnce(pipeline => ({ toArray: async () => aggregate(gateway, pipeline) }));
    const response = await app.inject('/v1/usage/services');
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.services.find(row => row.service === 'legacy')).toMatchObject({
      requests_window:null,requests_last_hour:null,succeeded:null,failed:null,cancelled:null,observed_tokens:null,
    });
    expect(body.services.find(row => row.service === 'flow')).toMatchObject({
      requests_window: 2, attempts: 3, succeeded: 1, failed: 0, cancelled: 1, observed_tokens: 5,
    });
    expect(body.total_requests_window).toBe(2);
  });


  it('separates last-24h logical outcomes from their attempts and tokens across the cutoff', async () => {
    const now = Date.parse('2026-11-30T15:10:00.000Z');
    const cutoff = now - 24 * 60 * 60 * 1000;
    const base = { account_email: 'user@example.com', account_id:'a'.repeat(24), usage_scope_version:1, product: 'flow', operation: 'flow_live' };
    const attempt = (request_id, at, status, source, total_tokens, other = {}) => ({
      ...base, request_id, occurred_at: new Date(at), status, usage: { source, total_tokens }, ...other,
    });
    const gateway = [
      attempt('crossing', cutoff - 1, 'FAILED', 'observed', 11, { retry_planned: true }),
      attempt('crossing', cutoff, 'SUCCEEDED', 'observed', 7),
      attempt('older', cutoff - 1, 'SUCCEEDED', 'observed', 100),
      attempt('cancelled', cutoff + 1, 'CANCELLED', 'estimated', 13),
      attempt('failed', now - 1, 'FAILED', 'observed', 5),
      attempt('pending', now - 1, 'FAILED', 'estimated', 3, { retry_planned: true }),
      attempt('exact-upper-bound', now, 'SUCCEEDED', 'observed', 500),
      attempt('later-than-upper-bound', now + 1, 'SUCCEEDED', 'observed', 600),
      attempt('foreign', now - 1, 'SUCCEEDED', 'observed', 900, { account_email: 'user@example.com', account_id:'b'.repeat(24) }),
    ];
    const log = (at, status, totalTokenCount, user_email = 'user@example.com') => ({
      created_at: new Date(at), user_email, status, usage_metadata: { totalTokenCount },
    });
    const legacy = [
      log(cutoff - 1, 'success', 50), log(cutoff, 'success', 2), log(now - 1, 'error', 3),
      log(now - 1, 'cancelled', 4), log(now, 'error', 500), log(now - 1, 'success', 600, 'other@example.com'),
    ];

    gatewayAggregate.mockImplementationOnce(pipeline => ({ toArray: async () => aggregate(gateway, pipeline) }));
    requestsAggregate.mockImplementationOnce(pipeline => ({ toArray: async () => aggregate(legacy, pipeline) }));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    let response;
    try {
      response = await app.inject('/v1/usage/services?days=30');
    } finally {
      clock.mockRestore();
    }
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.total_requests_today).toBe(4);
    expect(body.total_requests_window).toBe(5);
    const modern = body.services.find(s => s.service === 'flow');
    expect(modern).toMatchObject({
      requests_today: 4, requests_window: 5, attempts: 6, succeeded: 2, failed: 1,
      cancelled: 1, unresolved: 1, observed_tokens: 123, estimated_tokens: 16,
    });
    expect(modern.today).toEqual({
      attempts: 4, succeeded: 1, failed: 1, cancelled: 1, unresolved: 1, observed_tokens: 12, estimated_tokens: 16,
    });
    const older = body.services.find(s => s.service === 'legacy');
    expect(older).toMatchObject({
      requests_today:null,requests_window:null,succeeded:null,failed:null,cancelled:null,observed_tokens:null,
    });
    expect(older.today).toBeNull();
    expect(gatewayAggregate).toHaveBeenCalledTimes(1);
    expect(requestsAggregate).not.toHaveBeenCalled();
  });



  it('ranks the current Flow operations independently for Today and the longer window', async () => {
    const counts = [
      ['flow_chat', 8, 1], ['flow_solve', 7, 1], ['flow_ask', 6, 1],
      ['flow_cleanup', 5, 1], ['flow_command', 4, 1], ['flow_speak', 3, 1],
      ['flow_live', 2, 2],
    ];
    const now = Date.now();
    const events = counts.flatMap(([operation, windowCount, todayCount]) =>
      Array.from({ length: windowCount }, (_, i) => ({
        request_id: operation + '-' + i, operation, product: 'flow', account_email: 'user@example.com', account_id:'a'.repeat(24), usage_scope_version:1,
        occurred_at: new Date(now - (i < todayCount ? 3_600_000 : 172_800_000)),
        status: 'SUCCEEDED',
      })));
    // A known service with recorded use before Today has an empty Today ranking.
    events.push({ ...events[0], request_id: 'web-older', operation: 'web_chat', product: 'web', occurred_at: new Date(now - 172_800_000) });
    gatewayAggregate.mockImplementationOnce(pipeline => ({ toArray: async () => aggregate(events, pipeline) }));
    const response = await app.inject('/v1/usage/services?days=30');
    expect(response.statusCode).toBe(200);
    const services = response.json().services;
    const flow = services.find(s => s.service === 'flow');
    expect(flow.operations.map(row => row.operation)).toEqual(counts.slice(0, 6).map(([operation]) => operation));
    expect(flow.operations_today).toEqual([
      { operation: 'flow_live', requests_today: 2, requests: 2 },
      { operation: 'flow_ask', requests_today: 1, requests: 6 },
      { operation: 'flow_chat', requests_today: 1, requests: 8 },
      { operation: 'flow_cleanup', requests_today: 1, requests: 5 },
      { operation: 'flow_command', requests_today: 1, requests: 4 },
      { operation: 'flow_solve', requests_today: 1, requests: 7 },
    ]);
    const web = services.find(s => s.service === 'web');
    expect(web.operations).toHaveLength(1);
    expect(web.operations_today).toEqual([]);
    expect(services.find(s => s.service === 'legacy').operations_today).toEqual([]);
    expect(gatewayAggregate).toHaveBeenCalledTimes(1);
    expect(requestsAggregate).not.toHaveBeenCalled();
  });


  it('separates only server-tagged legacy operations while preserving totals, statuses, and windows', async () => {
    const now = Date.parse('2026-11-30T15:10:00.000Z');
    const hr = 60 * 60 * 1000;
    const entry = (age, status, totalTokenCount, extra) => ({
      model: 'gemini-embedding-001', user_email: 'user@example.com', created_at: new Date(now - age),
      usage_metadata: { totalTokenCount }, status, ...extra,
    });
    const today = [
      entry(1, 'success', 2, { operation: 'embedding' }),
      entry(hr + 1, 'error', 3, { operation: 'embedding' }),
      entry(2, 'cancelled', 5, { operation: 'generation' }),
      entry(3, 'success', 7, { operation: 'client-invented-label' }),
    ];
    const old = [
      entry(48 * hr, 'success', 11, { operation: 'embedding' }),
      entry(48 * hr, 'success', 13, { operation: 'generation' }),
      entry(48 * hr, 'success', 17),
      entry(48 * hr, 'error', 19),
      entry(48 * hr, 'success', 23),
    ];
    const excluded = [
      entry(0, 'success', 100, { operation: 'embedding' }),
      entry(31 * 24 * hr, 'success', 100, { operation: 'generation' }),
      entry(1, 'success', 100, { operation: 'embedding', user_email: 'other@example.com' }),
      entry(2, 'success', 100, { operation: 'embedding', user_email: undefined }),
    ];
    requestsAggregate.mockImplementationOnce(pipeline => ({ toArray: async () => aggregate([...today, ...old, ...excluded], pipeline) }));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    let response;
    try {
      response = await app.inject('/v1/usage/services?days=30');
    } finally {
      clock.mockRestore();
    }
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body).toMatchObject({total_requests_today:0,total_requests_window:0,daily_used:null,daily_limit:null,legacy_coverage:'unavailable'});
    const legacy=body.services.find(s=>s.service==='legacy');
    expect(legacy).toMatchObject({requests_window:null,observed_tokens:null,today:null,last_used:null,operations:[]});
    expect(requestsAggregate).not.toHaveBeenCalled();
    expect(getDailyUsage).not.toHaveBeenCalled();
    expect(gatewayAggregate).toHaveBeenCalledTimes(1);
  });

  it.each(['gateway'])('returns a sanitized 503 when %s usage aggregation fails', async (source) => {
    const target = source === 'gateway' ? gatewayAggregate : requestsAggregate;
    target.mockReturnValueOnce({ toArray: async () => { throw new Error('internal collection failure'); } });
    const response = await app.inject('/v1/usage/services');
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' });
    expect(response.body).not.toContain('internal collection failure');
  });

  it('returns a normal zero-usage summary when both queries succeed with no rows', async () => {
    const response = await app.inject('/v1/usage/services');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ total_requests_today: 0, total_requests_window: 0 });
    const { services } = response.json();
    expect(services.map(service => service.service)).toEqual(['web', 'flow', 'dictation', 'interview', 'legacy', 'coatcard']);
    expect(services.map(service => service.requests_window)).toEqual([0, 0, 0, 0, null, 0]);
    expect(services.find(service => service.service === 'coatcard')).toEqual({
      service: 'coatcard', label: 'Coatcard AI', quota_scope: 'gateway_hourly',
      requests_today: 0, requests_last_hour: 0, requests_window: 0, attempts: 0,
      succeeded: 0, failed: 0, cancelled: 0, unresolved: 0, observed_tokens: 0, estimated_tokens: 0,
      today: { succeeded: 0, failed: 0, cancelled: 0, observed_tokens: 0, estimated_tokens: 0, attempts: 0, unresolved: 0 },
      last_used: null, hourly_limit: null, operations: [], operations_today: [],
    });
  });

  it('merges real Coatcard-code usage into one friendly row without overriding its caps or other services', async () => {
    const at = new Date(Date.now() - 1_000);
    const base = { account_email: 'user@example.com', account_id:'a'.repeat(24), usage_scope_version:1, product: 'coatcard', operation: 'coatcard_ask', occurred_at: at };
    const events = [
      { ...base, request_id: 'retry', status: 'FAILED', retry_planned: true, usage: { source: 'observed', total_tokens: 2 } },
      { ...base, request_id: 'retry', status: 'SUCCEEDED', usage: { source: 'observed', total_tokens: 5 } },
      { ...base, request_id: 'another-account', account_email: 'user@example.com', account_id:'b'.repeat(24), status: 'SUCCEEDED' },
    ];
    gatewayAggregate.mockImplementationOnce(pipeline => ({ toArray: async () => aggregate(events, pipeline) }));
    const response = await app.inject('/v1/usage/services');
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.services.map(service => service.service)).toEqual(['coatcard', 'web', 'flow', 'dictation', 'interview', 'legacy']);
    expect(body.services.filter(service => service.service === 'coatcard')).toEqual([expect.objectContaining({
      label: 'Coatcard AI', quota_scope: 'gateway_hourly', requests_window: 1, requests_last_hour: 1,
      attempts: 2, succeeded: 1, failed: 0, cancelled: 0, unresolved: 0, observed_tokens: 7, estimated_tokens: 0,
      last_used: at.toISOString(), hourly_limit: null,
      operations: [{ operation: 'coatcard_ask', requests: 1, requests_today: expect.any(Number) }],
    })]);
    expect(body.total_requests_window).toBe(1);
    expect(body.services.find(service => service.service === 'flow').hourly_limit)
      .toEqual({ min_requests: 120, max_requests: 600, tokens: 400000 });
  });

  it('does not read modern gateway events for an unbound legacy session', async () => {
    activeUser = {email:'user@example.com',role:'user',sessionVersion:'v1'};
    const response=await app.inject('/v1/usage/services');
    expect(response.statusCode).toBe(200);
    expect(gatewayAggregate).not.toHaveBeenCalled();
    expect(requestsAggregate).not.toHaveBeenCalled();
    expect(getDailyUsage).not.toHaveBeenCalled();
    expect(response.json()).toMatchObject({gateway_coverage:'unavailable',totals_coverage:'unavailable',legacy_coverage:'unavailable'});
    expect(response.json().services.find(s=>s.service==='flow')).toMatchObject({requests_window:null,observed_tokens:null,today:null});
  });
  it('suppresses gateway events if immutable identity changes before projection', async () => {
    validateUsageIdentity.mockResolvedValueOnce({valid:true,...activeUser,verifiedAccountId:activeUser.accountId}).mockResolvedValueOnce({valid:false});
    const response=await app.inject('/v1/usage/services');
    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('IDENTITY_REAUTH_REQUIRED');
  });
  it('returns 503 when database is unavailable', async () => {
    vi.mocked(getDb).mockRejectedValueOnce(new Error('mongo down'));
    const response = await app.inject({ method: 'GET', url: '/v1/usage/services' });
    expect(response.statusCode).toBe(503);
    expect(response.json().code).toBe('DB_UNAVAILABLE');
  });
});


it('reports unlimited owner product ceilings without replacing observed usage, and reverts on current downgrade', async () => {
  activeUser.role = 'owner';
  gatewayAggregate.mockReturnValue({toArray:async()=>[{_id:{product:'flow',operation:'flow_chat'},requests_today:7,requests_window:14,requests_last_hour:3,observed_tokens:4321}]});
  let result = await app.inject('/v1/usage/services');
  expect(result.statusCode).toBe(200);
  let flow = result.json().services.find(s=>s.service==='flow');
  expect(flow.hourly_limit).toEqual({min_requests:null,max_requests:null,tokens:null,unlimited:true});
  expect(flow.requests_today).toBe(7);
  expect(flow.observed_tokens).toBe(4321);
  activeUser.role = 'admin';
  result = await app.inject('/v1/usage/services');
  flow = result.json().services.find(s=>s.service==='flow');
  expect(flow.hourly_limit).toEqual({min_requests:120,max_requests:600,tokens:400000});
});
