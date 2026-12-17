import Fastify from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { aggregate as evaluate } from '../helpers/gatewayUsageFixture.js';

const { getDb } = vi.hoisted(() => ({ getDb: vi.fn() }));
vi.mock('../../src/db/client.js', () => ({ getDb }));
import { analyticsRoutes } from '../../src/routes/analytics.js';

const now = new Date('2026-12-20T12:00:00.000Z');
const latest = '2026-12-19T18:00:03.000Z';
const legacyCovered = '2026-12-05T12:00:00.000Z';
const coverage = { from: '2026-11-20T12:00:00.000Z', to: now.toISOString(), legacy_from: legacyCovered,
  legacy_retention_days: 15, gateway: 'recorded_only', latency: 'legacy_only' };
const traffic = '/v1/analytics/time-series?scope=portfolio&days=30&interval=hour';
const instability = '/v1/analytics/errors/summary?scope=portfolio&days=30';
const legacy = (id, request_id, user_email, status, createdAt, latency_ms) => ({
  _id: id, request_id, user_email, status, created_at: new Date(createdAt), latency_ms,
});
const modern = (request_id, state, at, extra = {}) => ({
  request_id, status: state, occurred_at: new Date(at), product: 'web', operation: 'web_chat',
  account_email: 'fixture@example.test', ...extra,
});
const error = (id, type, at) => ({
  _id: id, timestamp: new Date(at), type, model: 'legacy-fixture', message: 'legacy diagnostic',
});

let app;
let actorRole;
let rows;
let aggregations;
let recent;
let fetchCollection;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  actorRole = 'owner';
  rows = {
    requests: [
      legacy('l-old', 'old-attempt', 'fixture@example.test', 'success', '2026-11-25T00:00:00Z', 500),
      legacy('retry-first', 'legacy-retried', 'Fixture@Example.Test', 'error', '2026-12-18T00:00:00Z', 100),
      legacy('retry-last', 'legacy-retried', 'fixture@example.test', 'success', latest, 40),
      legacy('l2', 'legacy-cancel', 'fixture@example.test', 'cancelled', latest, 20),
      legacy('l3', 'legacy-empty', 'different@example.test', 'empty', latest, null),
      legacy('l-anon', 'internal', null, 'success', latest, 999),
      legacy('l-end', 'exclusive-bound', 'fixture@example.test', 'success', now, 3),
    ],
    gateway_usage_events: [
      modern('gateway-old-fail', 'FAILED', '2026-11-25T00:00:00Z', { latency_ms: 4321 }),
      modern('gateway-retried', 'FAILED', '2026-12-18T23:14:00Z', { retry_planned: true }),
      modern('gateway-retried', 'SUCCEEDED', latest, { latency_ms: 9999 }),
      modern('gateway-unresolved', 'UNRESOLVED', latest),
      modern('gateway-cancel', 'CANCELLED', latest, { account_email: 'different@example.test', product: 'flow' }),
      modern('gateway-internal', 'SUCCEEDED', latest, { account_email: null }),
      modern('gateway-malformed', 'SUCCEEDED', latest, { account_email: ['not-an-account-field'] }),
      modern('gateway-future', 'SUCCEEDED', now),
      modern('gateway-before-window', 'SUCCEEDED', '2026-11-19T00:00:00Z'),
    ],
    errors: [error('err1', '429', latest), error('err2', 'timeout', '2026-11-25T00:00:00Z'), error('err3', '503', now)],
  };
  aggregations = Object.fromEntries(Object.entries(rows).map(([key, values]) => [
    key, vi.fn(pipeline => ({ toArray: async () => evaluate(values, pipeline) })),
  ]));
  recent = vi.fn(filter => ({ sort: () => ({ limit: limit => ({ toArray: async () =>
    evaluate(rows.errors, [{ $match: filter }, { $sort: { timestamp: -1 } }]).slice(0, limit).map(({ _id, ...item }) => item),
  }) }) }));
  fetchCollection = vi.fn(name => {
    if (!aggregations[name]) throw new Error('Unexpected collection');
    return { aggregate: aggregations[name], ...(name === 'errors' && { find: recent }) };
  });
  getDb.mockReset().mockResolvedValue({ collection: fetchCollection });
  app = Fastify();
  app.addHook('onRequest', async req => { req.user = { email: 'owner@example.test', role: actorRole }; });
  await app.register(analyticsRoutes);
});
afterEach(async () => { await app.close(); vi.useRealTimers(); });

it('merges bounded hourly UTC buckets, keeping logical outcomes and attempts separate', async () => {
  const result = await app.inject(traffic);
  expect(result.statusCode).toBe(200);
  expect(result.headers['cache-control']).toBe('no-store');
  expect(result.json()).toEqual({
    days: 30, interval: 'hour', scope: 'portfolio', coverage,
    buckets: [
      { _id: { year: 2026, month: 11, day: 25, hour: 0 }, total: 1, success: 0, errors: 1, avg_latency_ms: null,
        cancelled: 0, unresolved: 0, legacy_requests: 0, gateway_requests: 1, gateway_attempts: 1 },
      { _id: { year: 2026, month: 12, day: 19, hour: 18 }, total: 6, success: 2, errors: 1, avg_latency_ms: 30,
        cancelled: 2, unresolved: 1, legacy_requests: 3, gateway_requests: 3, gateway_attempts: 4 },
    ],
  });
  expect(aggregations.requests.mock.calls[0][0][0]).toEqual({ $match: {
    created_at: { $gte: new Date(legacyCovered), $lt: now },
    $expr: { $and: [{ $eq: [{ $type: '$user_email' }, 'string'] }, { $ne: ['$user_email', ''] }] },
  } });
  expect(aggregations.gateway_usage_events.mock.calls[0][0][0]).toEqual({ $match: {
    occurred_at: { $gte: new Date(coverage.from), $lt: now },
    $expr: { $and: [{ $eq: [{ $type: '$account_email' }, 'string'] }, { $ne: ['$account_email', ''] }] },
  } });
  expect(aggregations.requests.mock.calls[0][1]).toEqual({ maxTimeMS: 3000 });
  expect(aggregations.gateway_usage_events.mock.calls[0][1]).toEqual({ maxTimeMS: 3000 });
});

it('reports chronological day buckets with no hour key in portfolio daily mode', async () => {
  const result = await app.inject(traffic.replace('interval=hour', 'interval=day'));
  expect(result.statusCode).toBe(200);
  expect(result.json().buckets.map(row => row._id)).toEqual([
    { year: 2026, month: 11, day: 25 }, { year: 2026, month: 12, day: 19 },
  ]);
});

it('tracks gateway outcomes separately from existing legacy diagnostics', async () => {
  const result = await app.inject(instability);
  expect(result.statusCode).toBe(200);
  expect(result.json()).toEqual({ days: 30, scope: 'portfolio', coverage, by_type: { 429: 1 }, by_model: { 'legacy-fixture': 1 },
    recent: [{ timestamp: latest, type: '429', model: 'legacy-fixture', message: 'legacy diagnostic' }],
    gateway: { requests: 4, attempts: 5, succeeded: 1, failed: 1, cancelled: 1, unresolved: 1 },
  });
  expect(recent).toHaveBeenCalledWith({ timestamp: { $gte: new Date(legacyCovered), $lt: now } },
    { projection: { _id: 0 }, maxTimeMS: 3000 });
  expect(fetchCollection).not.toHaveBeenCalledWith('requests');
});

it('preserves default legacy and user analytics envelopes and does not read gateway events', async () => {
  const series = await app.inject('/v1/analytics/time-series?days=90');
  expect(series.statusCode).toBe(200);
  expect(Object.keys(series.json()).sort()).toEqual(['buckets', 'days', 'interval']);
  const errors = await app.inject('/v1/analytics/errors/summary?days=90');
  expect(errors.statusCode).toBe(200);
  expect(Object.keys(errors.json()).sort()).toEqual(['by_model', 'by_type', 'days', 'recent']);
  const users = await app.inject('/v1/analytics/users?scope=portfolio');
  expect(users.statusCode).toBe(200);
  expect(Object.keys(users.json()).sort()).toEqual(['days', 'users']);
  expect(aggregations.gateway_usage_events).not.toHaveBeenCalled();
});

it('keeps default time series and user latency additive and only samples measured valid durations', async () => {
  const account = 'latency-fixture@example.test';
  const fake = (id, duration, measured) => ({
    ...legacy(id, id, account, 'success', latest, duration),
    ...(measured === undefined ? {} : {latency_measured: measured}),
  });
  rows.requests.splice(0, rows.requests.length,
    fake('genuine-zero', 0, true),
    fake('legacy-positive', 42),
    fake('old-placeholder', 0),
    fake('marked-missing', 99, false),
    fake('exceeds-bound', Number.MAX_SAFE_INTEGER + 1, true));
  const series = await app.inject('/v1/analytics/time-series?days=30');
  const users = await app.inject('/v1/analytics/users?days=30');
  expect(series.statusCode).toBe(200);
  expect(users.statusCode).toBe(200);
  expect(series.json().buckets).toMatchObject([{total:5, avg_latency_ms:21, latency_samples:2}]);
  expect(users.json().users).toMatchObject([{email:account, total_requests:5, avg_latency_ms:21, latency_samples:2}]);
  expect(aggregations.gateway_usage_events).not.toHaveBeenCalled();
});

it.each([traffic, instability])('rejects portfolio windows beyond the documented limit before storage: %s', async url => {
  const result = await app.inject(url.replace('days=30', 'days=32'));
  expect(result.statusCode).toBe(400);
  expect(result.json().code).toBe('INVALID_REQUEST');
  expect(getDb).not.toHaveBeenCalled();
});

it.each([traffic, instability])('does not disclose portfolio analytics to an admin without owner role: %s', async url => {
  actorRole = 'admin';
  expect((await app.inject(url)).statusCode).toBe(403);
  expect(getDb).not.toHaveBeenCalled();
});

it.each([
  [traffic, 'requests'], [traffic, 'gateway_usage_events'],
  [instability, 'errors'], [instability, 'gateway_usage_events'],
])('does not turn any portfolio aggregation failure into empty data', async (url, collection) => {
  aggregations[collection].mockImplementationOnce(() => ({ toArray: async () => { throw new Error('fixture private failure'); } }));
  const result = await app.inject(url);
  expect(result.statusCode).toBe(503);
  expect(result.json()).toEqual({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' });
});

it('returns real empty portfolio data when both sources succeed with no attributed events', async () => {
  for (const collection of Object.values(rows)) collection.splice(0);
  expect((await app.inject(traffic)).json()).toMatchObject({ coverage, buckets: [] });
  expect((await app.inject(instability)).json()).toMatchObject({ coverage, by_type: {}, recent: [],
    gateway: { requests: 0, attempts: 0, succeeded: 0, failed: 0, cancelled: 0, unresolved: 0 },
  });
});
