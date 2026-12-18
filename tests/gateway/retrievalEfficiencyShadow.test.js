import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { createRetrievalEfficiencyShadow } from '../../src/gateway/retrievalEfficiencyShadow.js';
import { evaluateOpsShadow } from '../../src/gateway/opsShadowPlaybook.js';
import { modelRecommendationRoutes } from '../../src/routes/modelRecommendation.js';

const W = 900000;
function populate(shadow, embeds, hits, misses) {
  for (let i = 0; i < embeds; i++) shadow.observe('embedding_requested');
  for (let i = 0; i < hits; i++) shadow.observe('retrieval_hit');
  for (let i = 0; i < misses; i++) shadow.observe('retrieval_miss');
}
it('does not mistake unobserved retrievals or mismatched windows for confirmed misses', () => {
  let t = 1000;
  const shadow = createRetrievalEfficiencyShadow({ now: () => t });
  populate(shadow, 40, 20, 20);
  expect(shadow.snapshot()).toBeNull();
  t += W;
  populate(shadow, 80, 20, 29);
  expect(shadow.snapshot()).toBeNull(); // coverage < 80%
  populate(shadow, 0, 0, 32);
  expect(shadow.snapshot()).toBeNull(); // more results than starts in this process/window
});
it('recommends a retrieval review only from sufficient aggregate paired windows', async () => {
  let t = 1000;
  const now = () => t;
  const shadow = createRetrievalEfficiencyShadow({ now });
  populate(shadow, 40, 20, 20);
  t += W;
  populate(shadow, 80, 20, 55);
  const review = vi.fn(async snap => evaluateOpsShadow(snap, { now }));
  const app = Fastify();
  app.addHook('onRequest', async req => { req.user = { role: req.headers.role }; });
  app.register(modelRecommendationRoutes, { retrievalEfficiency: shadow, review, shadowEnabled: true });
  const url = '/v1/models/gateway-routing/shadow/retrieval-efficiency';
  try {
    const denied = await app.inject({ url, headers: { role: 'admin' } });
    expect(denied.statusCode).toBe(403);
    const result = await app.inject({ url, headers: { role: 'owner' } });
    expect(result.json()).toMatchObject({ id: 33, baseline: 'inspect_retrieval_efficiency', mode: 'shadow_only',
      stats: { embeddingCalls: 80, baselineEmbeddingCalls: 40, retrievalHits: 20, baselineRetrievalHits: 20 } });
    expect(review.mock.lastCall[1]).toEqual({ compare: false });
    t += 2 * W;
    expect((await app.inject({ url, headers: { role: 'owner' } })).json().status).toBe('insufficient_evidence');
  } finally { await app.close(); }
});
