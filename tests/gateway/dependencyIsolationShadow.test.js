import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { createDependencyIsolationShadow, measuredProviderReachability } from '../../src/gateway/dependencyIsolationShadow.js';
import { evaluateOpsShadow } from '../../src/gateway/opsShadowPlaybook.js';
import { modelRecommendationRoutes } from '../../src/routes/modelRecommendation.js';

it('does not turn missing/cancelled provider outcomes into good observations', () => {
  expect(measuredProviderReachability({ status: 'CANCELLED' })).toBeNull();
  expect(measuredProviderReachability({ providerStatus: 429 })).toBe('reachable');
  expect(measuredProviderReachability({ providerStatus: 503 })).toBe('server_error');
  expect(measuredProviderReachability({ status: 'SUCCEEDED' })).toBe('reachable');
});
it.each([[false, false, 'investigate_redis_dependency'], [true, false, 'observe'], [false, true, 'observe']])(
  'isolates Redis only when the other measured dependencies stay healthy', async (mongoBad, providerBad, baseline) => {
    let t = 1000;
    const now = () => t;
    const dep = createDependencyIsolationShadow({ now });
    for (let i = 0; i < 30; i++) {
      dep.health(i < 8 ? 'error' : 'ok', mongoBad && i < 8 ? 'error' : 'ok');
      dep.health('ok', 'ok'); // burst does not over-sample
      dep.provider({ providerStatus: providerBad && i < 8 ? 503 : 200 });
      t += 10_000;
    }
    const app = Fastify();
    const review = vi.fn(async snap => evaluateOpsShadow(snap, { now }));
    app.addHook('onRequest', async req => { req.user = { role: req.headers.role }; });
    app.register(modelRecommendationRoutes, { dependencyShadow: dep, shadowEnabled: true, review });
    const url = '/v1/models/gateway-routing/shadow/dependency-isolation';
    try {
      const denied = await app.inject({ url, headers: { role: 'admin' } });
      expect(denied.statusCode).toBe(403);
      const response = await app.inject({ url, headers: { role: 'owner' } });
      expect(response.json()).toMatchObject({ id: 30, baseline, samples: 30 });
      expect(review.mock.lastCall[1]).toEqual({ compare: false });
      t += 601000;
      dep.health('ok', 'ok');
      expect((await app.inject({ url, headers: { role: 'owner' } })).json().status).toBe('insufficient_evidence');
    } finally { await app.close(); }
  });
