import Fastify from 'fastify';
import { it, expect, vi } from 'vitest';
import { classifyKeyShadowVerdict, createKeyCapacityShadow } from '../../src/gateway/keyCapacityShadow.js';
import { evaluateOpsShadow } from '../../src/gateway/opsShadowPlaybook.js';
import { modelRecommendationRoutes } from '../../src/routes/modelRecommendation.js';

it.each([
  [{ status: 'SUCCEEDED' }, 'other_observed'],
  [{ retryReason: 'empty_text' }, 'other_observed'],
  [{ providerStatus: 429, providerErrorClass: 'RATE_LIMITED' }, 'throttled'],
  [{ providerStatus: 401, providerErrorClass: 'KEY_INVALID' }, 'invalid'],
  [{ providerStatus: 403, providerErrorClass: 'KEY_LEAKED' }, 'invalid'],
  [{ providerStatus: 403, providerErrorClass: 'KEY_PERMISSION' }, 'invalid'],
  [{ providerStatus: 403, providerErrorClass: 'OTHER' }, 'other_observed'],
  [{ providerStatus: 503, providerErrorClass: 'OTHER' }, 'other_observed'],
  [{ status: 'FAILED', retryable: true }, null],
  [null, null],
])('counts only confirmed provider verdicts %#', (reply, label) => {
  expect(classifyKeyShadowVerdict(reply)).toBe(label);
});

function fill(obs, product, { throws = 0, invalid = 0, samples = 50 } = {}) {
  for (let n = 0; n < samples; n++) obs.observe(product, n < throws ? 'throttled' : n < throws + invalid ? 'invalid' : 'other_observed');
}

it('keeps windows and inventory scopes separate; does not guess when current samples or prior history are missing', () => {
  let t = 1000;
  const obs = createKeyCapacityShadow({ now: () => t });
  fill(obs, 'shared');
  expect(obs.snapshot('shared')).toBeNull();
  t += 300_000;
  fill(obs, 'web', { throws: 15 });
  expect(obs.snapshot('web')).toBeNull();
  fill(obs, 'shared', { samples: 29 });
  expect(obs.snapshot('shared')).toBeNull();
  obs.observe('shared', 'throttled');
  expect(obs.snapshot('shared')).toMatchObject({ samples: 30 });
  t += 600_000;
  expect(obs.snapshot('shared')).toBeNull();
});

it.each([[15, 0, 'review_provider_quota'], [15, 5, 'review_pool_health'], [0, 5, 'review_pool_health'], [0, 0, 'observe']])(
  'reports quota pressure and invalid credentials separately through the owner API', async (throttled, bad, baseline) => {
    let t = 1000;
    const obs = createKeyCapacityShadow({ now: () => t });
    fill(obs, 'shared');
    t += 300_000;
    fill(obs, 'shared', { throws: throttled, invalid: bad });
    const review = vi.fn(async input => evaluateOpsShadow(input, { now: () => t }));
    const app = Fastify();
    app.addHook('onRequest', async request => { request.user = { role: request.headers.role }; });
    app.register(modelRecommendationRoutes, { shadowEnabled: true, review, keyShadow: obs, poolMode: () => 'enforce' });
    const url = '/v1/models/gateway-routing/shadow/key-capacity?product=flow';
    try {
      expect((await app.inject({ url, headers: { role: 'admin' } })).statusCode).toBe(403);
      expect((await app.inject({ url: url.replace('flow', 'unknown'), headers: { role: 'owner' } })).statusCode).toBe(400);
      const r = await app.inject({ url, headers: { role: 'owner' } });
      expect(r.json()).toMatchObject({ pool: 'shared', id: 11, baseline, basis: 'primary_provider_attempts_not_unique_keys' });
      expect(review).toHaveBeenCalledWith(expect.objectContaining({ samples: 50 }), { compare: false });
      const separate = await app.inject({ url: url.replace('flow', 'coatcard'), headers: { role: 'owner' } });
      expect(separate.json()).toMatchObject({ status: 'insufficient_evidence' });
    } finally { await app.close(); }
  });
