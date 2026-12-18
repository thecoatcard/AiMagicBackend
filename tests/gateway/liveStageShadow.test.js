import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { createLiveStageShadow } from '../../src/gateway/liveStageShadow.js';
import { evaluateOpsShadow } from '../../src/gateway/opsShadowPlaybook.js';
import { modelRecommendationRoutes } from '../../src/routes/modelRecommendation.js';

const W = 900_000;
function fill(observer, { enrollBad = 0, setupBad = 0 } = {}) {
  for (let i = 0; i < 40; i++) {
    observer.observe(i < enrollBad ? 'enrollment_failed' : 'enrollment_ok');
    observer.observe(i < setupBad ? 'setup_failed' : 'setup_ok');
  }
}
it.each([[0, 12, 'investigate_live_upstream'], [9, 12, 'observe'], [0, 0, 'observe']])(
  'distinguishes healthy enrollment from a setup-stage rise only when cohorts are comparable', async (enrollBad, setupBad, baseline) => {
    let t = 1000;
    const liveStage = createLiveStageShadow({ now: () => t });
    fill(liveStage);
    expect(liveStage.snapshot()).toBeNull();
    t += W;
    fill(liveStage, { enrollBad, setupBad });
    const app = Fastify();
    const review = vi.fn(async snap => evaluateOpsShadow(snap, { now: () => t }));
    app.addHook('onRequest', async req => { req.user = { role: req.headers.role }; });
    app.register(modelRecommendationRoutes, { liveStage, shadowEnabled: true, review });
    const url = '/v1/models/gateway-routing/shadow/live-setup';
    try {
      const denied = await app.inject({ url, headers: { role: 'admin' } });
      expect(denied.statusCode).toBe(403);
      const ready = await app.inject({ url, headers: { role: 'owner' } });
      expect(ready.json()).toMatchObject({ id: 20, baseline, mode: 'shadow_only', basis: 'coatcard_eligible_enrollment_and_live_setup' });
      expect(review.mock.lastCall[1]).toEqual({ compare: false });
      t += 2 * W;
      expect((await app.inject({ url, headers: { role: 'owner' } })).json().status).toBe('insufficient_evidence');
    } finally { await app.close(); }
  });
