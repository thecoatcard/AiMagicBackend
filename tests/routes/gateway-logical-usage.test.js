import { aggregate } from '../helpers/gatewayUsageFixture.js';
import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';

const { getDb } = vi.hoisted(() => ({ getDb: vi.fn() }));
vi.mock('../../src/db/client.js', () => ({ getDb }));
vi.mock('../../src/db/users.js', () => ({ getUser: vi.fn(async () => ({ plan: 'free' })) }));
vi.mock('../../src/middleware/rateLimiter.js', () => ({ getDailyUsage: vi.fn(async () => ({ used: 0 })) }));
vi.mock('../../src/redis/systemConfig.js', () => ({ getPlanDailyLimit: vi.fn(async () => 25), getGatewayTokenLimits: vi.fn(async () => null) }));

import { analyticsRoutes } from '../../src/routes/analytics.js';
import { adminGatewayUsageRoutes } from '../../src/routes/admin/gatewayUsage.js';
import { gatewayUsageRoutes } from '../../src/routes/gatewayUsage.js';

let app;
afterEach(() => app?.close());

it('deduplicates retry attempts in the installed, service and admin usage endpoints', async () => {
  const when = new Date(Date.now() - 60_000);
  const base = { account_email: 'owner@example.test',account_id:'a'.repeat(24),usage_scope_version:1,product: 'flow', operation: 'flow_live', occurred_at: when };
  const event = (id, status, retry_planned, tokens) => ({
    ...base, request_id: id, status, retry_planned, usage: { source: 'observed', total_tokens: tokens },
  });
  const events = [
    event('retried', 'SUCCEEDED', undefined, 7),
    event('retried', 'FAILED', true, 3),
    event('failed', 'FAILED', undefined, 2),
    event('pending', 'FAILED', true, 5),
    { ...event('different-account', 'SUCCEEDED', undefined, 1), account_email: 'someone@example.test',account_id:'b'.repeat(24) },
  ];
  getDb.mockResolvedValue({ collection: name => ({
    aggregate: pipe => ({ toArray: async () => aggregate(name === 'gateway_usage_events' ? events : [], pipe) }),
    find: () => ({ sort: () => ({ limit: () => ({ toArray: async () => [] }) }) }),
  }) });
  app = Fastify();
  app.addHook('onRequest', async request => {
    request.user = { accountId:base.account_id,email: base.account_email, product: 'flow', sessionVersion: 'v2', installationId: 'synthetic', role: 'owner' };request.headers.authorization='Bearer fixture';
  });
  app.register(analyticsRoutes,{validateUsageIdentity:async()=>({valid:true,accountId:base.account_id,verifiedAccountId:base.account_id,email:base.account_email,product:'flow',installationId:'synthetic'})});
  app.register(adminGatewayUsageRoutes);
  app.register(gatewayUsageRoutes,{validateIdentity:async()=>({valid:true,accountId:base.account_id,verifiedAccountId:base.account_id,email:base.account_email,product:'flow',installationId:'synthetic'})});
  await app.ready();

  const query = new URLSearchParams({ from: new Date(when.getTime() - 1000).toISOString(), to: new Date().toISOString() });
  const installed = await app.inject('/v1/ai/usage?' + query);
  expect(installed.statusCode).toBe(200);
  expect(installed.json()).toMatchObject({
    request_count: 3, attempt_count: 4, request_outcomes: { succeeded: 1, failed: 1, unresolved: 1 },
    observed: { event_count: 4, counters: { total_tokens: 17 } },
  });
  const services = await app.inject('/v1/usage/services');
  expect(services.statusCode).toBe(200);
  expect(services.json().services.find(row => row.service === 'flow')).toMatchObject({
    requests_window: 3, attempts: 4, succeeded: 1, failed: 1, unresolved: 1, observed_tokens: 17,
  });
  query.set('email', base.account_email);
  const admin = await app.inject('/v1/admin/ai/usage?' + query);
  expect(admin.statusCode).toBe(200);
  expect(admin.json()).toMatchObject({
    totals: { total_requests: 3, total_attempts: 4, succeeded: 1, failed: 1, unresolved: 1 },
    by_user: [{ requests: 3, attempts: 4, unresolved: 1 }],
  });
});

it('supports filtering owner usage to Developer API attempts only', async () => {
  const occurred_at = new Date(Date.now() - 30_000);
  const base = { account_email: 'owner@example.test', occurred_at, status: 'SUCCEEDED' };
  const events = [
    { ...base, request_id: 'flow-request', product: 'flow', operation: 'flow_live', usage: { source: 'observed', total_tokens: 80 } },
    { ...base, request_id: 'api-request', product: 'api', operation: 'api_chat', usage: { source: 'observed', total_tokens: 20 } },
  ];
  getDb.mockResolvedValue({ collection: () => ({
    aggregate: pipe => ({ toArray: async () => aggregate(events, pipe) }),
    find: filter => ({ sort: () => ({ limit: n => ({ toArray: async () => aggregate(events, [{ $match: filter }, { $limit: n }]) }) }) }),
  }) });
  app = Fastify();
  app.addHook('onRequest', async request => { request.user = { email: base.account_email, role: 'owner' }; });
  app.register(adminGatewayUsageRoutes);
  await app.ready();
  const api = await app.inject('/v1/admin/ai/usage?product=api');
  expect(api.statusCode).toBe(200);
  expect(api.json().by_product.map(row => row.product)).toEqual(['api']);
  expect(api.json().recent_events.map(row => row.product)).toEqual(['api']);
  expect(api.json().totals).toMatchObject({ total_requests: 1, observed_tokens: 20 });
  const flow = await app.inject('/v1/admin/ai/usage?product=flow');
  expect(flow.statusCode).toBe(200);
  expect(flow.json().by_product.map(row => row.product)).toEqual(['flow']);
  expect(flow.json().totals).toMatchObject({ total_requests: 1, observed_tokens: 80 });
  const invalid = await app.inject('/v1/admin/ai/usage?product=not-a-product');
  expect(invalid.statusCode).toBe(400);
  expect(invalid.json().code).toBe('INVALID_REQUEST');
});

it.each([
  ['/v1/admin/ai/usage?from=2026-02-30T00:00:00Z&to=2026-03-02T00:00:00Z', false],
  ['/v1/admin/ai/usage?from=2024-02-28T00:00:00Z&to=2024-02-30T00:00:00.000Z', false],
  ['/v1/admin/ai/usage?from=2024-02-29T24:00:00Z&to=2024-03-02T00:00:00Z', false],
  ['/v1/admin/ai/usage?from=2024-02-29T00:00:00Z&to=2024-03-01T00:00:00.000Z', true],
  ['/v1/admin/ai/usage?to=2024-02-30T00:00:00.000Z', false],
  ['/v1/admin/ai/usage?from=2024-01-01T00:00:00Z&to=2024-03-01T00:00:00Z', false],
  ['/v1/admin/ai/usage', true],
])('validates canonical UTC calendar dates for %s', async (url, valid) => {
  getDb.mockClear();
  getDb.mockResolvedValue({ collection: () => ({
    aggregate: () => ({ toArray: async () => [] }),
    find: () => ({ sort: () => ({ limit: () => ({ toArray: async () => [] }) }) }),
  }) });
  app = Fastify();
  app.addHook('onRequest', async request => { request.user = { email: 'owner@example.test', role: 'owner' }; });
  app.register(adminGatewayUsageRoutes);
  const response = await app.inject(url);
  if (!valid) {
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('INVALID_REQUEST');
    expect(getDb).not.toHaveBeenCalled();
  } else {
    expect(response.statusCode).toBe(200);
    const { from, to } = response.json();
    if (url.includes('2024-02-29')) {
      expect(from).toBe('2024-02-29T00:00:00.000Z');
      expect(to).toBe('2024-03-01T00:00:00.000Z');
    } else {
      expect(new Date(to) - new Date(from)).toBe(7 * 86_400_000);
    }
  }
});

it('anchors the default start seven days before historical to and keeps the range half-open', async () => {
  const dates = [
    ['before-start', '2024-02-22T23:59:59.999Z'],
    ['exact-start', '2024-02-23T00:00:00.000Z'],
    ['before-end', '2024-02-29T23:59:59.999Z'],
    ['exact-end', '2024-03-01T00:00:00.000Z'],
  ];
  const events = dates.map(([id, occurredAt]) => ({
    _id: id, request_id: id, account_email: 'owner@example.test', product: 'flow',
    operation: 'flow_live', status: 'SUCCEEDED', occurred_at: new Date(occurredAt),
  }));
  const find = vi.fn(filter => ({
    sort: () => ({ limit: () => ({ toArray: async () => aggregate(events, [{ $match: filter }]) }) }),
  }));
  getDb.mockResolvedValue({ collection: () => ({
    find,
    aggregate: pipeline => ({ toArray: async () => aggregate(events, pipeline) }),
  }) });
  app = Fastify();
  app.addHook('onRequest', async request => { request.user = { email: 'owner@example.test', role: 'owner' }; });
  app.register(adminGatewayUsageRoutes);

  const to = '2024-03-01T00:00:00.000Z';
  const from = '2024-02-23T00:00:00.000Z';
  const result = await app.inject('/v1/admin/ai/usage?to=' + to);
  expect(result.statusCode).toBe(200);
  expect(result.json()).toMatchObject({ from, to, totals: { total_requests: 2, total_attempts: 2 } });
  expect(result.json().recent_events.map(event => event.request_id)).toEqual(['exact-start', 'before-end']);
  expect(find).toHaveBeenCalledWith({ occurred_at: { $gte: new Date(from), $lt: new Date(to) } }, expect.anything());

  const explicit = await app.inject('/v1/admin/ai/usage?from=' + from + '&to=' + to);
  expect(explicit.statusCode).toBe(200);
  expect(explicit.json()).toEqual(result.json());
});

it('labels relay audio in owner recent events without reclassifying provider tokens', async () => {
  const occurred_at = new Date(Date.now() - 30_000);
  const base = { account_email: 'owner@example.test', product: 'flow', operation: 'flow_live', status: 'SUCCEEDED', occurred_at };
  const events = [
    { ...base, _id: 'mixed', request_id: 'mixed', usage: { source: 'observed', total_tokens: 13, audio_input_bytes: 640 } },
    { ...base, _id: 'audio', request_id: 'audio', usage: { source: 'estimated', audio_output_bytes: 0 } },
    { ...base, _id: 'tokens', request_id: 'tokens', usage: { source: 'observed', total_tokens: 0 } },
    { ...base, _id: 'none', request_id: 'none', usage: null },
  ];
  getDb.mockResolvedValue({ collection: () => ({
    aggregate: pipe => ({ toArray: async () => aggregate(events, pipe) }),
    find: () => ({ sort: () => ({ limit: () => ({ toArray: async () => events }) }) }),
  }) });
  app = Fastify();
  app.addHook('onRequest', async request => { request.user = { email: base.account_email, role: 'owner' }; });
  app.register(adminGatewayUsageRoutes);
  const result = await app.inject('/v1/admin/ai/usage');
  expect(result.statusCode).toBe(200);
  expect(result.json().recent_events.map(event => event.usage)).toEqual([
    { ...events[0].usage, audio_source: 'estimated' }, { ...events[1].usage, audio_source: 'estimated' }, events[2].usage, null,
  ]);
  expect(result.json()).toMatchObject({ totals: { observed_tokens: 13, estimated_tokens: 0, total_requests: 4 } });
  expect(events[0].usage).not.toHaveProperty('audio_source');
});

it('pages >100 owner accounts with deterministic ties, one null row and unchanged recent event limit', async () => {
  const when = new Date('2026-11-29T00:00:00.000Z');
  const base = { occurred_at: when, product: 'flow', status: 'SUCCEEDED', operation: 'flow_chat' };
  const emails = Array.from({ length: 105 }, (_, i) => 'user' + String(i).padStart(3, '0') + '@example.test');
  const rows = emails.slice().reverse().map(account_email => ({ ...base, account_email, request_id: account_email }));
  rows.push({ ...base, account_email: null, request_id: 'internal' });
  rows.push({ ...base, account_email: emails[104], request_id: 'another-request' });
  rows.push({ ...base, account_email: 'other-product@example.test', product: 'api', request_id: 'another-product' });
  const eventLimit = vi.fn(n => ({ toArray: async () => rows.slice(0, n).map((row, i) => ({ ...row, _id: 'attempt-final:00000000-0000-0000-0000-' + String(i).padStart(12, '0') })) }));
  getDb.mockClear();
  getDb.mockResolvedValue({ collection: () => ({
    aggregate: pipe => ({ toArray: async () => aggregate(rows, pipe) }),
    find: () => ({ sort: () => ({ limit: eventLimit }) }),
  }) });
  app = Fastify();
  app.addHook('onRequest', async request => { request.user = { email: 'owner@example.test', role: 'owner' }; });
  app.register(adminGatewayUsageRoutes);

  const query = new URLSearchParams({
    from: '2026-11-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z', product: 'flow', limit: '2',
  });
  const endpoint = '/v1/admin/ai/usage?';
  const first = await app.inject(endpoint + query);
  expect(first.statusCode).toBe(200);
  const one = first.json();
  expect(one.by_user_page).toMatchObject({ total: 106, has_more: true, next_cursor: expect.any(String) });
  expect(one.by_user.map(x => x.email)).toEqual([emails[104], null, ...emails.slice(0, 98)]);
  expect(one.recent_events).toHaveLength(2);
  expect(one.by_user[0].requests).toBe(2);
  expect(one.by_user[0]).not.toHaveProperty('page_email');

  query.set('user_cursor', one.by_user_page.next_cursor);
  const second = await app.inject(endpoint + query);
  expect(second.statusCode).toBe(200);
  const two = second.json();
  expect(two.by_user.map(x => x.email)).toEqual(emails.slice(98, 104));
  expect(two.recent_events).toHaveLength(2);
  expect(two.by_user_page).toEqual({ total: 106, has_more: false, next_cursor: null });
  expect(two.totals).toEqual(one.totals);
  expect(eventLimit.mock.calls).toEqual([[3], [3]]);

  getDb.mockClear();
  for (const [field, value] of [
    ['product', 'api'], ['email', emails[0]], ['to', '2026-12-02T00:00:00.000Z'],
    ['from', ''], ['user_cursor', 'a'.repeat(3073)], ['user_cursor', 'garbage'],
    ['user_limit', '101'], ['user_limit', '0'], ['user_limit', '2junk'],
  ]) {
    const invalid = new URLSearchParams(query);
    invalid.set(field, value);
    expect((await app.inject(endpoint + invalid)).statusCode, field + ' must fail').toBe(400);
  }
  expect(getDb).not.toHaveBeenCalled();

  query.delete('user_cursor');
  query.set('user_limit', '2');
  const small = (await app.inject(endpoint + query)).json();
  expect(small.by_user.map(x => x.email)).toEqual([emails[104], null]);
  query.set('user_cursor', small.by_user_page.next_cursor);
  const afterNull = (await app.inject(endpoint + query)).json();
  expect(afterNull.by_user.map(x => x.email)).toEqual(emails.slice(0, 2));
  expect(afterNull.by_user_page.total).toBe(106);
});

it('does not report a 0-account page when the account aggregation fails', async () => {
  getDb.mockResolvedValue({ collection: () => ({
    aggregate: steps => ({ toArray: async () => {
      if (steps.at(-1).$facet) throw new Error('private synthetic failure');
      return [];
    } }),
    find: () => ({ sort: () => ({ limit: () => ({ toArray: async () => [] }) }) }),
  }) });
  app = Fastify();
  app.addHook('onRequest', async request => { request.user = { email: 'owner@example.test', role: 'owner' }; });
  app.register(adminGatewayUsageRoutes);
  const res = await app.inject('/v1/admin/ai/usage');
  expect(res.statusCode).toBe(503);
  expect(res.json()).toEqual({ code: 'GATEWAY_UNAVAILABLE', error: 'Admin usage analytics temporarily unavailable' });
});

it('pages recent attempts across identical timestamps without shifting account pages or totals', async () => {
  const from = '2026-11-01T00:00:00.000Z';
  const to = '2026-12-01T00:00:00.000Z';
  const sameTime = '2026-11-29T00:00:00.000Z';
  const build = (n, date = sameTime, overrides = {}) => ({
    _id: 'attempt-final:00000000-0000-0000-0000-' + String(n).padStart(12, '0'),
    request_id: 'fixture-request-' + n,
    account_email: n % 2 ? 'alice@example.test' : 'bob@example.test',
    product: 'flow', status: 'SUCCEEDED', operation: 'flow_chat',
    occurred_at: new Date(date), credential_id: 'fixture-not-public',
    ...overrides,
  });
  const selected = [
    build(70, '2026-11-30T00:00:00.000Z'),
    ...Array.from({ length: 55 }, (_, i) => build(55 - i)),
    build(80, from),
  ];
  const rows = [
    ...selected.slice().reverse(),
    build(81, to), build(82, '2026-10-31T23:59:59.999Z'), build(83, sameTime, { product: 'api' }),
  ];
  const matches = (row, filter) => Object.entries(filter).every(([key, value]) => {
    if (key === '$or') return value.some(part => matches(row, part));
    if (value instanceof Date) return row[key].valueOf() === value.valueOf();
    if (value && typeof value === 'object') {
      return (!value.$gte || row[key] >= value.$gte) && (!value.$lt || row[key] < value.$lt);
    }
    return row[key] === value;
  });
  const find = vi.fn(filter => ({
    sort: spec => ({
      limit: n => ({
        toArray: async () => aggregate(rows.filter(row => matches(row, filter)), [{ $sort: spec }, { $limit: n }]),
      }),
    }),
  }));
  getDb.mockClear();
  getDb.mockResolvedValue({ collection: () => ({
    aggregate: pipe => ({ toArray: async () => aggregate(rows, pipe) }),
    find,
  }) });
  app = Fastify();
  app.addHook('onRequest', async request => { request.user = { email: 'owner@example.test', role: 'owner' }; });
  app.register(adminGatewayUsageRoutes);

  const endpoint = '/v1/admin/ai/usage?';
  const query = new URLSearchParams({ from, to, product: 'flow', user_limit: '1' });
  const first = await app.inject(endpoint + query);
  expect(first.statusCode).toBe(200);
  const one = first.json();
  expect(one.recent_events_page).toMatchObject({ has_more: true, next_cursor: expect.any(String) });
  expect(one.recent_events.map(x => x.event_id)).toEqual(selected.slice(0, 50).map(x => x._id));
  expect(one.recent_events[0]).not.toHaveProperty('credential_id');
  expect(one.by_user_page.has_more).toBe(true);

  query.set('event_cursor', one.recent_events_page.next_cursor);
  const second = await app.inject(endpoint + query);
  expect(second.statusCode).toBe(200);
  const two = second.json();
  expect(two.recent_events.map(x => x.event_id)).toEqual(selected.slice(50).map(x => x._id));
  expect(two.recent_events_page).toEqual({ has_more: false, next_cursor: null });
  expect(two.by_user).toEqual(one.by_user);
  expect(two.by_user_page).toEqual(one.by_user_page);
  expect(two.totals).toEqual(one.totals);

  const both = new URLSearchParams(query);
  both.set('user_cursor', one.by_user_page.next_cursor);
  const bothResponse = await app.inject(endpoint + both);
  expect(bothResponse.statusCode).toBe(200);
  expect(bothResponse.json().by_user[0].email).not.toBe(one.by_user[0].email);
  expect(bothResponse.json().recent_events).toEqual(two.recent_events);

  getDb.mockClear();
  for (const [field, value] of [
    ['product', 'api'], ['email', 'alice@example.test'], ['to', '2026-12-02T00:00:00.000Z'],
    ['from', ''], ['event_cursor', 'a'.repeat(257)], ['event_cursor', one.by_user_page.next_cursor],
    ['user_cursor', one.recent_events_page.next_cursor],
  ]) {
    const invalid = new URLSearchParams(query);
    invalid.set(field, value);
    expect((await app.inject(endpoint + invalid)).statusCode, field + ' must fail').toBe(400);
  }
  expect(getDb).not.toHaveBeenCalled();

  const noResults = new URLSearchParams({ from, to, email: 'nobody@example.test' });
  const empty = (await app.inject(endpoint + noResults)).json();
  expect(empty.recent_events).toEqual([]);
  expect(empty.recent_events_page).toEqual({ has_more: false, next_cursor: null });
});
