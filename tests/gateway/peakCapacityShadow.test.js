import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { createPeakCapacityShadow } from '../../src/gateway/peakCapacityShadow.js';
import { evaluateOpsShadow } from '../../src/gateway/opsShadowPlaybook.js';
import { modelRecommendationRoutes } from '../../src/routes/modelRecommendation.js';

const hour = 3600000;
const day = 24 * hour;
const batch = shadow => { for (let i = 0; i < 36; i++) shadow.batchWait(250); };

it('does not use a different UTC hour, too few samples, or repeated health reads from the same instant', () => {
  let t = 5 * hour;
  const shadow = createPeakCapacityShadow({ now: () => t });
  for (let n = 0; n < 3; n++) {
    t = 5 * hour + n * day;
    batch(shadow);
    t += hour + n * (n === 2 ? 0 : hour);
    batch(shadow);
    shadow.pool({ active: 10, leased: 10 });
    shadow.pool({ active: 10, leased: 9 });
    shadow.pool({ active: 0, leased: 1 });
  }
  t = 7 * hour + 2 * day;
  expect(shadow.snapshot()).toBeNull();
});

it('recommends a review from three completed matched days, not solely an occupancy spike', async () => {
  let t = 6 * hour;
  const now = () => t;
  const shadow = createPeakCapacityShadow({ now });
  for (let n = 0; n < 3; n++) {
    t = 5 * hour + n * day;
    batch(shadow);
    t += hour;
    for (let i = 0; i < 36; i++) shadow.batchWait(5000);
    for (let i = 0; i < 3; i++) {
      shadow.pool({ active: 10, leased: 9 });
      t += 10 * 60000;
    }
  }
  expect(shadow.snapshot()).toBeNull(); // the most recent hour has not finished
  t = 7 * hour + 2 * day;
  const review = vi.fn(async data => evaluateOpsShadow(data, { now }));
  const app = Fastify();
  app.addHook('onRequest', async request => { request.user = { role: request.headers.role }; });
  app.register(modelRecommendationRoutes, { peakShadow: shadow, shadowEnabled: true, review });
  const url = '/v1/models/gateway-routing/shadow/peak-capacity';
  try {
    const denied = await app.inject({ url, headers: { role: 'admin' } });
    expect(denied.statusCode).toBe(403);
    const result = await app.inject({ url, headers: { role: 'owner' } });
    expect(result.json()).toMatchObject({ id: 31, baseline: 'review_peak_capacity',
      stats: { repeatedPeakDays: 3, baselineQueueP95Ms: 250, peakQueueP95Ms: 8000, poolUtilization: .9 } });
    expect(review.mock.lastCall[1]).toEqual({ compare: false });
    t += day;
    expect((await app.inject({ url, headers: { role: 'owner' } })).json().status).toBe('insufficient_evidence');
  } finally { await app.close(); }
});
