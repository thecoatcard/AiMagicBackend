import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { createDictationLimitShadow, dictationLimitSample } from '../../src/gateway/dictationLimitShadow.js';
import { evaluateOpsShadow } from '../../src/gateway/opsShadowPlaybook.js';
import { modelRecommendationRoutes } from '../../src/routes/modelRecommendation.js';

const clean = { product: 'flow', operation: 'flow_live', inBytes: 480000, wasOpen: true, confirmed: true, reason: 'client_close' };
it('uses bounded audio classes, not wall-clock session time or ambiguous failures', () => {
  expect(dictationLimitSample(clean)).toEqual({ product: 'flow', bucket: 'long', limit: false });
  expect(dictationLimitSample({ ...clean, inBytes: 159_998, reason: 'idle_timeout' })).toEqual({ product: 'flow', bucket: 'short', limit: true });
  expect(dictationLimitSample({ ...clean, reason: 'max_duration' })).toMatchObject({ limit: true });
  for (const excluded of [{ inBytes: 0 }, { inBytes: 160032 }, { inBytes: 999 }, { reason: 'client_disconnected' },
    { reason: 'input_budget' }, { reason: 'hello_timeout' }, { wasOpen: false }, { confirmed: false }, { product: 'coatcard' }]) {
    expect(dictationLimitSample({ ...clean, ...excluded })).toBeNull();
  }
});

it('keeps platform cohorts separate and reports only matched long-versus-short audio evidence', async () => {
  let clock = 1000;
  const shadow = createDictationLimitShadow({ now: () => clock });
  for (let i = 0; i < 35; i++) {
    shadow.observe({ product: 'flow', bucket: 'short', limit: false });
    shadow.observe({ product: 'dictation', bucket: 'long', limit: true });
  }
  expect(shadow.snapshot('flow')).toBeNull();
  expect(shadow.snapshot('dictation')).toBeNull();
  for (let i = 0; i < 35; i++) shadow.observe({ product: 'flow', bucket: 'long', limit: i < 7 });
  const review = vi.fn(async snap => evaluateOpsShadow(snap, { now: () => clock }));
  const app = Fastify();
  app.addHook('onRequest', async req => { req.user = { role: req.headers.role }; });
  app.register(modelRecommendationRoutes, { dictationLimits: shadow, shadowEnabled: true, review });
  const url = '/v1/models/gateway-routing/shadow/dictation-limits?product=flow';
  try {
    expect((await app.inject({ url, headers: { role: 'admin' } })).statusCode).toBe(403);
    const result = await app.inject({ url, headers: { role: 'owner' } });
    expect(result.json()).toMatchObject({ id: 21, baseline: 'review_long_session_limits', product: 'flow', mode: 'shadow_only' });
    expect(review.mock.lastCall[1]).toEqual({ compare: false });
    clock += 2 * 900_000;
    expect((await app.inject({ url, headers: { role: 'owner' } })).json().status).toBe('insufficient_evidence');
  } finally { await app.close(); }
});
