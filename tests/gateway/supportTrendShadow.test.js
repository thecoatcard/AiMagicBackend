import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { createLiveStageShadow } from '../../src/gateway/liveStageShadow.js';
import { supportTrendSnapshot, supportTrendWindows } from '../../src/gateway/supportTrendShadow.js';
import { modelRecommendationRoutes } from '../../src/routes/modelRecommendation.js';
import { evaluateOpsShadow } from '../../src/gateway/opsShadowPlaybook.js';

const w = 900_000;
const now = () => 2 * w + 1000;
const windows = supportTrendWindows(now());
const ticketCounts = { category: 'voice_setup', current: { windowStart: windows.currentStart, count: 20 },
  baseline: { windowStart: windows.baselineStart, count: 5 } };

it('rejects wrong windows, untagged inputs or raw narrative, and awaits trusted enrollment counts', () => {
  expect(supportTrendSnapshot({ ...ticketCounts, category: 'arbitrary' }, null, { now })).toBeNull();
  expect(supportTrendSnapshot({ ...ticketCounts, current: { ...ticketCounts.current, windowStart: 0 } }, null, { now })).toBeNull();
  expect(supportTrendSnapshot({ ...ticketCounts, current: { ...ticketCounts.current, subject: 'private text' } }, null, { now })).toBeNull();
  expect(supportTrendSnapshot(ticketCounts, null, { now }).samples).toBe(0);
  const small = { currentStart: w, baselineStart: 0, current: { total: 20, failed: 2 }, baseline: { total: 31, failed: 1 } };
  expect(supportTrendSnapshot(ticketCounts, small, { now }).samples).toBe(0);
});

it('joins owner-supplied counts to real enrollment buckets without reading ticket contents', async () => {
  let time = 1000;
  const liveStage = createLiveStageShadow({ now: () => time });
  for (let i = 0; i < 35; i++) liveStage.observe(i < 1 ? 'enrollment_failed' : 'enrollment_ok');
  time += w;
  for (let i = 0; i < 35; i++) liveStage.observe(i < 9 ? 'enrollment_failed' : 'enrollment_ok');
  time += w;
  liveStage.observe('enrollment_ok'); // A new partial window cannot evict our completed baseline.
  const app = Fastify();
  const review = vi.fn(async data => evaluateOpsShadow(data, { now }));
  app.addHook('onRequest', async req => { req.user = { role: req.headers.role }; });
  app.register(modelRecommendationRoutes, { liveStage, shadowEnabled: true, review,
    supportSnapshot: (body, e) => supportTrendSnapshot(body, e, { now }), supportWindows: () => windows });
  const url = '/v1/models/gateway-routing/shadow/support-trend';
  const post = role => app.inject({ method: 'POST', url, payload: ticketCounts, headers: { role } });
  try {
    const denied = await post('admin');
    expect(denied.statusCode).toBe(403);
    expect(review).not.toHaveBeenCalled();
    const guide = await app.inject({ url, headers: { role: 'owner' } });
    expect(guide.json()).toMatchObject({ category: 'voice_setup', window: windows });
    const result = await post('owner');
    expect(result.json()).toMatchObject({ id: 36, baseline: 'review_voice_setup_flow',
      stats: { voiceSetupTickets: 20, baselineVoiceSetupTickets: 5, enrollmentFailureRate: 9 / 35 } });
    expect(review.mock.lastCall[1]).toEqual({ compare: false });
  } finally { await app.close(); }
});
