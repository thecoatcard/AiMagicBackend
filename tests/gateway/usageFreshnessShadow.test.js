import { expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { createUsageFreshnessShadow, readPersistAge } from '../../src/gateway/usageFreshnessShadow.js';
import { evaluateOpsShadow } from '../../src/gateway/opsShadowPlaybook.js';
import { modelRecommendationRoutes } from '../../src/routes/modelRecommendation.js';

const ID = num => '12345678-aaaa-bbbb-cccc-' + String(num).padStart(12, '0');
const W = 900_000;
function fill(shadow, from, queued, durable, lag) {
  for (let i = 0; i < queued; i++) shadow.observe('queued', ID(from + i));
  for (let i = 0; i < durable; i++) shadow.observe('durable', ID(from + i));
  shadow.lag(lag);
}

it('reads only the oldest stream ID and does not interpret malformed or future replies as zero', async () => {
  const evalRedis = vi.fn().mockResolvedValueOnce('1234-0').mockResolvedValueOnce(0)
    .mockResolvedValueOnce('5000-4').mockResolvedValueOnce('x');
  const redis = { eval: evalRedis };
  await expect(readPersistAge(redis, 'fixture', () => 2000)).resolves.toBe(766);
  expect(evalRedis.mock.calls[0][0]).toContain('oldest[1][1]');
  expect(evalRedis.mock.calls[0].slice(1)).toEqual([1, 'fixture']);
  await expect(readPersistAge(redis, 'fixture', () => 2000)).resolves.toBe(0);
  await expect(readPersistAge(redis, 'fixture', () => 2000)).resolves.toBeNull();
  await expect(readPersistAge(redis, 'fixture', () => 2000)).resolves.toBeNull();
});

it('deduplicates both stages across adjacent windows; missing or stale evidence never becomes zero usage', () => {
  let t = 1000;
  const s = createUsageFreshnessShadow({ now: () => t });
  fill(s, 1, 50, 50, 500);
  expect(s.snapshot()).toBeNull();
  t += W;
  fill(s, 100, 70, 30, 5000);
  s.observe('durable', ID(105));
  s.observe('durable', ID(1));
  s.observe('queued', ID(1));
  s.observe('queued', 'not-a-request');
  expect(s.snapshot().stats).toMatchObject({ logicalRequests: 70, dashboardRequests: 30, persistLagMs: 5000 });
  s.lag(null);
  expect(s.snapshot()).toBeNull();
  s.lag(5000);
  t += 421_000;
  expect(s.snapshot()).toBeNull();
  t = 2 * W + 1000;
  fill(s, 200, 80, 0, 5000);
  expect(s.snapshot()).toBeNull();
});

it('abstains on disjoint samples and counts only durable receipts from the same queued cohort', () => {
  let t = 1000;
  const s = createUsageFreshnessShadow({ now: () => t });
  fill(s, 1, 40, 40, 500);
  t += W;
  fill(s, 200, 40, 0, 2500);
  for (let i = 0; i < 40; i++) s.observe('durable', ID(i + 300));
  expect(s.snapshot()).toBeNull();
  for (let i = 0; i < 30; i++) s.observe('durable', ID(i + 200));
  expect(s.snapshot()).toMatchObject({
    samples: 30, stats: { logicalRequests: 40, dashboardRequests: 30, baselineDashboardRequests: 40 },
  });
});

it('surfaces an ingest-to-persistence gap from confirmed volume in the owner report only', async () => {
  let t = 1000;
  const s = createUsageFreshnessShadow({ now: () => t });
  fill(s, 10, 49, 45, 100);
  t += W;
  fill(s, 100, 64, 35, 4200);
  const review = vi.fn(async snapshot => evaluateOpsShadow(snapshot, { now: () => t }));
  const app = Fastify();
  app.addHook('onRequest', async req => { req.user = { role: req.headers.role }; });
  app.register(modelRecommendationRoutes, { usageFreshness: s, review, shadowEnabled: true });
  const url = '/v1/models/gateway-routing/shadow/usage-freshness';
  try {
    const admin = await app.inject({ url, headers: { role: 'admin' } });
    expect(admin.statusCode).toBe(403);
    expect(review).not.toHaveBeenCalled();
    const result = await app.inject({ url, headers: { role: 'owner' } });
    expect(result.json()).toMatchObject({ id: 19, baseline: 'flag_delayed_reporting', mode: 'shadow_only' });
    expect(result.body).not.toContain(ID(100));
    expect(review.mock.lastCall[1]).toEqual({ compare: false });
  } finally { await app.close(); }
});
