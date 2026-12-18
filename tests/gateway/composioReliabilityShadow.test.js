import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { classifyComposioSchemaSignal, createComposioReliabilityShadow, recognizedComposioToolkit } from '../../src/gateway/composioReliabilityShadow.js';
import { evaluateOpsShadow } from '../../src/gateway/opsShadowPlaybook.js';
import { modelRecommendationRoutes } from '../../src/routes/modelRecommendation.js';

it('maps only known toolkits and explicit provider schema signals', () => {
  expect(recognizedComposioToolkit('GMAIL_GET_LABEL')).toBe('GMAIL');
  expect(recognizedComposioToolkit('CUSTOM_UNKNOWN')).toBeNull();
  expect(recognizedComposioToolkit(undefined)).toBeNull();
  expect(classifyComposioSchemaSignal({ status: 504 })).toBe('timeout');
  expect(classifyComposioSchemaSignal({ name: 'APIConnectionTimeoutError' })).toBe('timeout');
  expect(classifyComposioSchemaSignal({ name: 'ComposioToolSchemaInvalidError' })).toBe('validation');
  expect(classifyComposioSchemaSignal({ name: 'ComposioToolNotFoundError' })).toBe('observed');
  expect(classifyComposioSchemaSignal({ code: 'ECONNRESET' })).toBeNull();
});

it.each([['timeout', 'timeout', 'investigate_shared_connector'], ['validation', 'observed', 'review_toolkit_schema'],
  ['timeout', 'observed', 'observe']])('uses a known cohort comparison for %s vs %s', async (a, b, baseline) => {
  let t = 1000;
  const shadow = createComposioReliabilityShadow({ now: () => t });
  for (let i = 0; i < 30; i++) {
    shadow.observe('GMAIL', 'observed');
    shadow.observe('NOTION', 'observed');
  }
  expect(shadow.snapshot()).toBeNull();
  t += 900000;
  for (let i = 0; i < 30; i++) {
    shadow.observe('GMAIL', i < 6 ? a : 'observed');
    shadow.observe('NOTION', i < 6 ? b : 'observed');
    shadow.observe('UNKNOWN_PRIVATE', 'timeout');
  }
  const app = Fastify();
  const review = vi.fn(async snap => evaluateOpsShadow(snap, { now: () => t }));
  app.addHook('onRequest', async req => { req.user = { role: req.headers.role }; });
  app.register(modelRecommendationRoutes, { composioReliability: shadow, shadowEnabled: true, review });
  const url = '/v1/models/gateway-routing/shadow/composio-reliability';
  try {
    const denied = await app.inject({ url, headers: { role: 'admin' } });
    expect(denied.statusCode).toBe(403);
    const result = await app.inject({ url, headers: { role: 'owner' } });
    expect(result.json()).toMatchObject({ id: 23, mode: 'shadow_only', baseline });
    expect(result.body).not.toMatch(/GMAIL|NOTION|UNKNOWN_PRIVATE/);
    expect(review.mock.lastCall[1]).toEqual({ compare: false });
  } finally { await app.close(); }
});
