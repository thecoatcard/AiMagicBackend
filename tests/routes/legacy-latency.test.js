import Fastify from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../src/db/client.js', () => ({ getDb: vi.fn() }));
import { getDb } from '../../src/db/client.js';
import { analyticsRoutes } from '../../src/routes/analytics.js';

const recent = new Date(Date.UTC(2026,11,17));
const earlier = new Date(Date.UTC(2026,11,10));
let app, aggregate;
let rows;
const row = (duration, extras = {}) => ({
  model:"fixture", status:"error", user_email:"fixture@example.test", latency_ms:duration, created_at:recent, ...extras,
});

// Evaluate only the operators in the real latency aggregate; no Mongo server.
function evaluate(expr, document) {
  if (typeof expr === "string" && expr.startsWith("$")) return document[expr.slice(1)];
  if (!expr || typeof expr !== "object") return expr;
  const [op, args] = Object.entries(expr)[0];
  if (op === "$isNumber") return typeof evaluate(args, document) === "number";
  const values = args.map(value => evaluate(value, document));
  if (op === "$and") return values.every(Boolean);
  if (op === "$or") return values.some(Boolean);
  const [left, right] = values;
  if (op === "$gt") return left > right;
  if (op === "$gte") return left >= right;
  if (op === "$lte") return left <= right;
  if (op === "$eq") return left === right;
  if (op === "$ne") return left !== right;
  if (op === "$cond") return left ? right : values[2];
  throw new Error("Unexpected fixture operator: " + op);
}
function samples(expr, dataset) {
  return dataset.map(value => evaluate(expr, value)).filter(value => typeof value === "number");
}

beforeEach(async () => {
  vi.spyOn(Date, "now").mockReturnValue(recent.valueOf());
  rows = [row(0), row(0,{latency_measured:true}), row(24), row(undefined), row(-3), row(120,{latency_measured:false}), row(999,{created_at:earlier})];
  aggregate = vi.fn(pipeline => ({
    toArray: async () => {
      const match = pipeline.find(stage => "$match" in stage)?.$match;
      const group = pipeline.find(stage => "$group" in stage).$group;
      const dataset = rows.filter(value => !match?.created_at || value.created_at >= match.created_at.$gte);
      const count = samples((group.samples ?? group.latency_samples).$sum, dataset).reduce((a,b)=>a+b,0);
      const values = samples(group.latency?.$sum ?? group.avg_latency_ms.$avg, dataset);
      const sum = values.reduce((a,b)=>a+b,0);
      if (group.latency) {
        expect(group.maximum.$max).toEqual(group.latency.$sum);
        return [{_id:{model:"fixture",status:"error"}, count:dataset.length, retries:0, latency:sum, samples:count, maximum: values.length ? Math.max(...values) : null}];
      }
      return [{_id:group._id === "$user_email" ? "fixture@example.test" : {year:2026,month:12,day:17},
        total:dataset.length, avg_latency_ms:count ? sum/count : null, latency_samples:count}];
    },
  }));
  vi.mocked(getDb).mockResolvedValue({collection: name => {
    expect(name).toBe("requests");
    return {aggregate};
  }});
  app = Fastify();
  app.addHook("onRequest", async req => { req.user={email:"owner@example.test",role:"owner"}; });
  await app.register(analyticsRoutes);
});
afterEach(async () => { await app.close(); vi.restoreAllMocks(); });

it("keeps the same analytics window and count, but omits unknown placeholders from latency denominators", async () => {
  for (const [path, field] of [["time-series", "buckets"], ["users", "users"]]) {
    const res = await app.inject({url:"/v1/analytics/"+path+"?days=1"});
    expect(res.statusCode).toBe(200);
    expect(res.json()[field][0]).toMatchObject({total:6, avg_latency_ms:12, latency_samples:2});
    const pipeline = aggregate.mock.calls.at(-1)[0];
    expect(pipeline[0].$match.created_at.$gte.valueOf()).toBe(recent.valueOf()-86400_000);
  }
});

it("distinguishes a true measured zero from no sample while retaining the /usage numeric fallback", async () => {
  rows = [row(0), row(null), row(0,{latency_measured:true})];
  for (const [phase, count] of [[0,1],[1,0]]) {
    if (phase) rows.pop();
    const totals = (await app.inject({url:"/v1/usage"})).json();
    expect(totals.overall).toMatchObject({total_requests:rows.length, avg_latency_ms:0, max_latency_ms:0, latency_samples:count});
    expect(totals.by_model[0]).toMatchObject({latency_samples:count});
    const buckets = (await app.inject({url:"/v1/analytics/time-series?days=1"})).json().buckets;
    expect(buckets[0]).toMatchObject({avg_latency_ms:count ? 0 : null, latency_samples:count});
  }
});
