import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { createFallbackHeadroomShadow } from '../../src/gateway/fallbackHeadroomShadow.js';
import { evaluateOpsShadow } from '../../src/gateway/opsShadowPlaybook.js';
import { modelRecommendationRoutes } from '../../src/routes/modelRecommendation.js';

const hour = 3_600_000;
const day = hour * 24;
function fill(shadow, product = 'flow', total = 30, lost = 6) {
  for (let i = 0; i < total; i++) shadow.record(product, i < lost);
}

it('does not compare a different UTC hour or a smaller product cohort', () => {
  let t = 4 * hour;
  const shadow = createFallbackHeadroomShadow({ now: () => t });
  fill(shadow);
  t += day + hour;
  fill(shadow);
  t += day - hour;
  fill(shadow, 'web');
  expect(shadow.snapshot('web')).toBeNull();
  fill(shadow, 'flow', 29);
  expect(shadow.snapshot('flow')).toBeNull();
  shadow.record('flow', true);
  expect(shadow.snapshot('flow')).toBeNull(); // only one prior matched hour
  t += 8 * day;
  fill(shadow);
  expect(shadow.snapshot('flow')).toBeNull(); // old process-local windows expired
});

it('recognizes repeated exhaustion at a stable high rate, not an isolated single spike', () => {
  for (const high of [true, false]) {
    let t = 4 * hour;
    const shadow = createFallbackHeadroomShadow({ now: () => t });
    fill(shadow, 'flow', 30, high ? 6 : 0);
    t += day;
    fill(shadow, 'flow', 30, high ? 6 : 0);
    t += day;
    fill(shadow);
    const value = shadow.snapshot('flow');
    expect(value.stats.repeatedPeak).toBe(high);
    expect(evaluateOpsShadow(value, { now: () => t }).baseline).toBe(high ? 'review_fallback_capacity' : 'observe');
  }
});

it('exposes only an owner shadow recommendation for matched backend evidence', async () => {
  let t = 4 * hour;
  const shadow = createFallbackHeadroomShadow({ now: () => t });
  const review = vi.fn(async data => evaluateOpsShadow(data, { now: () => t }));
  const app = Fastify();
  app.addHook('onRequest', async req => { req.user = { role: req.headers.role }; });
  app.register(modelRecommendationRoutes, { headroom: shadow, shadowEnabled: true, review });
  const url = '/v1/models/gateway-routing/shadow/fallback-headroom?product=flow';
  try {
    expect((await app.inject({ url, headers: { role: 'admin' } })).statusCode).toBe(403);
    expect((await app.inject({ url, headers: { role: 'owner' } })).json().status).toBe('insufficient_evidence');
    expect(review).not.toHaveBeenCalled();
    for (let d = 0; d < 3; d++) {
      t = 4 * hour + d * day;
      fill(shadow);
    }
    const report = await app.inject({ url, headers: { role: 'owner' } });
    expect(report.json()).toMatchObject({ mode: 'shadow_only', id: 12, baseline: 'review_fallback_capacity' });
    expect(review.mock.lastCall[1]).toEqual({ compare: false });
    expect((await app.inject({ url: url.replace('flow', 'bogus'), headers: { role: 'owner' } })).statusCode).toBe(400);
  } finally { await app.close(); }
});
