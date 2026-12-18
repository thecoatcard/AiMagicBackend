import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { confirmedDeadLetterCategory, createDeadLetterShadow } from '../../src/gateway/deadLetterShadow.js';
import { evaluateOpsShadow } from '../../src/gateway/opsShadowPlaybook.js';
import { modelRecommendationRoutes } from '../../src/routes/modelRecommendation.js';

it('categorizes unreadable jobs and only confirmed storage validation as validation clusters', () => {
  expect(confirmedDeadLetterCategory(null, new Error('anything'))).toBe('unreadable');
  expect(confirmedDeadLetterCategory({}, { code: 121 })).toBe('storage_validation');
  expect(confirmedDeadLetterCategory({}, { writeErrors: [{ code: 121 }, { code: 121 }] })).toBe('storage_validation');
  expect(confirmedDeadLetterCategory({}, { code: 121, writeErrors: [{ code: 121 }, { code: 91 }] })).toBe('other');
  expect(confirmedDeadLetterCategory({}, new Error('validation timeout'))).toBe('other');
});
it('abstains on scarce or uncertain move receipts and discards expired samples', () => {
  let t = 1000;
  const counts = createDeadLetterShadow({ now: () => t });
  for (let i = 0; i < 29; i++) counts.observe('unreadable');
  expect(counts.snapshot()).toBeNull();
  counts.observe('unreadable');
  expect(counts.snapshot()).toMatchObject({ stats: { failedEntries: 30, dominantValidationShare: 1 } });
  for (let i = 0; i < 5; i++) counts.observe('unconfirmed');
  expect(counts.snapshot()).toBeNull();
  t += 2 * 60 * 60_000;
  expect(counts.snapshot()).toBeNull();
});
it.each([[28, 1, 'inspect_validation_cluster'], [15, 15, 'observe']])(
  'reports only the dominant single cluster via the owner-only route', async (unreadable, validation, baseline) => {
    const now = () => 1000;
    const counts = createDeadLetterShadow({ now });
    for (let i = 0; i < unreadable; i++) counts.observe('unreadable');
    for (let i = 0; i < validation; i++) counts.observe('storage_validation');
    for (let i = unreadable + validation; i < 30; i++) counts.observe('other');
    const review = vi.fn(async snapshot => evaluateOpsShadow(snapshot, { now }));
    const app = Fastify();
    app.addHook('onRequest', async req => { req.user = { role: req.headers.role }; });
    app.register(modelRecommendationRoutes, { deadShadow: counts, shadowEnabled: true, review });
    const url = '/v1/models/gateway-routing/shadow/dead-letter-clusters';
    try {
      expect((await app.inject({ url, headers: { role: 'admin' } })).statusCode).toBe(403);
      const result = await app.inject({ url, headers: { role: 'owner' } });
      expect(result.json()).toMatchObject({ id: 17, mode: 'shadow_only', baseline });
      expect(review.mock.lastCall[1]).toEqual({ compare: false });
    } finally { await app.close(); }
  });
