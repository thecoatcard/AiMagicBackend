import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/db/client.js', () => ({getDb:vi.fn()}));
import { getDb } from '../../src/db/client.js';
import { adminGatewayUsageRoutes } from '../../src/routes/admin/gatewayUsage.js';

const from = new Date('2026-12-01T00:00:00.000Z');
const to = new Date('2026-12-02T00:00:00.000Z');
const at = new Date('2026-12-01T11:00:00.000Z');
const email = 'fixture@example.test';
let app;
let legacy;
let gateway;
let recent;

function runCount(rows, pipe) {
  const [match, group, count] = pipe;
  expect(count).toEqual({$count:'requests'});
  const matched = rows.filter(row => Object.entries(match.$match).every(([key, value]) => {
    if (typeof value === 'string') return row[key] === value;
    if ('$gte' in value) return row[key] >= value.$gte && row[key] < value.$lt;
    return value.$type === 'string' && typeof row[key] === 'string' && row[key] !== value.$ne;
  }));
  const keys = matched.map(row => JSON.stringify(Object.values(group.$group._id).map(key => row[key.slice(1)])));
  return keys.length ? [{requests: new Set(keys).size}] : [];
}
const l = (id, extras = {}) => ({user_email:email, client_product:'coatcard', request_id:id, created_at:at, ...extras});
const g = (id, extras = {}) => ({account_email:email, product:'coatcard', request_id:id, occurred_at:at, ...extras});
const endpoint = (params = '') => '/v1/admin/ai/usage?from=' + from.toISOString() + '&to=' + to.toISOString() + params;

beforeEach(async () => {
  recent = [];
  app = Fastify();
  app.addHook('preHandler', async request => {
    request.user = { role: request.headers['x-fixture-role'] ?? 'owner', supportSession: request.headers['x-fixture-support'] === 'yes' };
  });
  await app.register(adminGatewayUsageRoutes);
  legacy = vi.fn(pipe => ({toArray:async () => runCount([
    l('Legacy A'), l('Legacy A'), l('Unattributed', {client_product:undefined}), l('Unrelated app', {client_product:'flow'}),
    l('Other member', {user_email:'another@example.test'}), l('At exact end', {created_at:to}),
    l('At exact start', {created_at:from}), l(''), l('No account', {user_email:null}),
  ], pipe)}));
  gateway = vi.fn(pipe => ({toArray:async () => {
    if (pipe.at(-1).$count) return runCount([
      g('Native A'), g('Native A'), g('Native B'), g('Native other', {account_email:'another@example.test'}),
      g('Different product', {product:'flow'}), g('At exact end', {occurred_at:to}),
    ],pipe);
    expect(pipe[1].$group._id).toBe('$request_id');
    if (pipe.some(stage => stage.$group?._id === '$product')) {
      return [{_id:'coatcard', requests:4, attempts:5, succeeded:3, failed:1, cancelled:0, unresolved:0, observed_tokens:10, estimated_tokens:0}];
    }
    expect(pipe.at(-1).$facet).toHaveProperty('rows');
    return [{rows:[],counts:[]}];
  }}));
  vi.mocked(getDb).mockResolvedValue({ collection(name) {
    if (name === 'requests') return {aggregate:legacy};
    expect(name).toBe('gateway_usage_events');
    return {aggregate:gateway, find:() => ({sort:() => ({limit:() => ({toArray:async () => recent})})})};
  }});
});
afterEach(async () => { await app.close(); });

describe('owner Coatcard recorded request coverage', () => {
  it('counts attributed streams and gateway logical IDs once under the same account/window without changing existing totals', async () => {
    const response = await app.inject({url:endpoint('&product=coatcard&email=Fixture%40Example.test')});
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      totals:{total_requests:4,total_attempts:5}, by_product:[{product:'coatcard',requests:4,attempts:5}],
      by_user_page:{total:0,has_more:false,next_cursor:null}, by_user:[], recent_events:[],
      product_coverage:{ product:'coatcard', coverage:'attributed_only', recorded_legacy_requests:2, recorded_gateway_requests:2, total_recorded_requests:4 },
    });
    expect(legacy).toHaveBeenCalledExactlyOnceWith(expect.any(Array), {maxTimeMS:3000});
  });

  it('shows only package-shaped reported Coatcard versions in recent activity; historical or invalid is null', async () => {
    recent = [
      g('known', { reported_app_version: '1.2.3-rc.1', usage: { source:'observed', audio_input_bytes:20 } }),
      g('historical'),
      g('invalid', { reported_app_version: 'not a package version' }),
      g('other', { product: 'flow', reported_app_version: '2.0.0' }),
    ];
    const response = await app.inject({ url: endpoint() });
    expect(response.statusCode).toBe(200);
    expect(response.json().recent_events.map(row => [row.request_id, row.reported_app_version]))
      .toEqual([['known', '1.2.3-rc.1'], ['historical', null], ['invalid', null], ['other', null]]);
    expect(response.json().recent_events[0].usage).toEqual({source:'observed',audio_input_bytes:20,audio_source:'estimated'});
    for (const headers of [{ 'x-fixture-role': 'admin' }, { 'x-fixture-support': 'yes' }]) {
      const restricted = await app.inject({ url: endpoint(), headers });
      expect(restricted.statusCode).toBe(200);
      expect(restricted.json().recent_events[0]).not.toHaveProperty('reported_app_version');
    }
  });

  it('adds coverage to all-products queries but does not query legacy for other product filters', async () => {
    const all = await app.inject({url:endpoint()});
    expect(all.json().product_coverage).toMatchObject({recorded_legacy_requests:3, recorded_gateway_requests:3});
    legacy.mockClear();
    const flow = await app.inject({url:endpoint('&product=flow')});
    expect(flow.statusCode).toBe(200);
    expect(flow.json()).not.toHaveProperty('product_coverage');
    expect(legacy).not.toHaveBeenCalled();
  });

  it('keeps true attributable zeros distinct from an unavailable additive read', async () => {
    const none = await app.inject({url:endpoint('&email=empty%40example.test')});
    expect(none.json().product_coverage).toMatchObject({
      coverage:'attributed_only', recorded_legacy_requests:0, recorded_gateway_requests:0, total_recorded_requests:0,
    });
    legacy.mockImplementationOnce(() => ({toArray:async () => { throw new Error('offline fixture'); }}));
    const unavailable = await app.inject({url:endpoint()});
    expect(unavailable.statusCode).toBe(200);
    expect(unavailable.json()).toMatchObject({
      totals:{total_requests:4},
      product_coverage:{ coverage:'unavailable', recorded_legacy_requests:null, recorded_gateway_requests:null, total_recorded_requests:null },
    });
  });
});
