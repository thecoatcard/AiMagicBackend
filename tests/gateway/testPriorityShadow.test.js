import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { testPrioritySnapshot } from '../../src/gateway/testPriorityShadow.js';
import { modelRecommendationRoutes } from '../../src/routes/modelRecommendation.js';
import { evaluateOpsShadow } from '../../src/gateway/opsShadowPlaybook.js';

const now = () => 12_000_000;
const record = (fixture, kind = 'unresolved_stream', outcome = 'confirmed') => ({ fixture, kind, outcome });
const baseline = [...Array.from({ length: 20 }, (_, i) => record(i + 1)),
  ...Array.from({ length: 16 }, (_, i) => record(i + 21, 'connector_status'))];
const ready = { observedAt: now(), records: baseline };

it('deduplicates normalized receipts and rejects conflicting or extra identifying information', () => {
  expect(testPrioritySnapshot({ ...ready, records: [...baseline, baseline[0]] }, { now })).toMatchObject({
    samples: 36, stats: { unresolvedIncidents: 20, connectorStatusIncidents: 16 } });
  expect(testPrioritySnapshot({ ...ready, records: [...baseline, record(1, 'long_dictation')] }, { now })).toBeNull();
  expect(testPrioritySnapshot({ ...ready, records: [...baseline, { ...record(37), account: 'private' }] }, { now })).toBeNull();
  expect(testPrioritySnapshot({ ...ready, records: [...baseline, record(37, 'unrecognized')] }, { now })).toBeNull();
});

it('abstains on tied, unknown or old evidence', () => {
  const balanced = [...baseline, ...Array.from({ length: 4 }, (_, i) => record(i + 40, 'connector_status'))];
  expect(evaluateOpsShadow(testPrioritySnapshot({ ...ready, records: balanced }, { now }), { now }).baseline).toBe('observe');
  expect(testPrioritySnapshot({ ...ready, records: baseline.map((row, i) => i < 6 ? { ...row, outcome: 'unknown' } : row) },
    { now }).samples).toBe(0);
  expect(evaluateOpsShadow(testPrioritySnapshot({ ...ready, observedAt: now() - 900001 }, { now }), { now }).status).toBe('insufficient_evidence');
});

it('reports a priority only to the owner and never executes it', async () => {
  const app = Fastify();
  const review = vi.fn(async snap => evaluateOpsShadow(snap, { now }));
  app.addHook('onRequest', async req => { req.user = { role: req.headers.role }; });
  app.register(modelRecommendationRoutes, { prioritySnapshot: input => testPrioritySnapshot(input, { now }), review, shadowEnabled: false });
  const url = '/v1/models/gateway-routing/shadow/test-priority';
  const post = role => app.inject({ url, method: 'POST', headers: { role }, payload: ready });
  try {
    const denied = await post('admin');
    expect(denied.statusCode).toBe(403);
    expect(review).not.toHaveBeenCalled();
    const result = await post('owner');
    expect(result.json()).toMatchObject({ id: 29, mode: 'shadow_only', baseline: 'prioritize_stream_tests' });
    expect(review.mock.lastCall[1]).toEqual({ compare: false });
  } finally { await app.close(); }
});
