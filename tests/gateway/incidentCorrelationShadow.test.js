import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { createIncidentCorrelationShadow } from '../../src/gateway/incidentCorrelationShadow.js';
import { evaluateOpsShadow } from '../../src/gateway/opsShadowPlaybook.js';
import { modelRecommendationRoutes } from '../../src/routes/modelRecommendation.js';

it('ignores repeated templates and private non-operational areas', () => {
  const incident = createIncidentCorrelationShadow();
  for (let i = 0; i < 10; i++) incident.observe('adminNoKeys');
  incident.observe('adminNewTicket');
  incident.observe('newDeviceLogin');
  incident.observe('adminKeyPoolLow');
  expect(incident.snapshot()).toBeNull();
});

it('finds three distinct alerts across two incident signal types only when their timestamps overlap', () => {
  let clock = 1000;
  const incident = createIncidentCorrelationShadow({ now: () => clock });
  incident.observe('adminQueueBacklog');
  clock += 50000;
  incident.observe('adminWorkerFailure');
  clock += 90000;
  incident.observe('adminHighFailureRate');
  expect(evaluateOpsShadow(incident.snapshot(), { now: () => clock }).baseline).toBe('observe');
  incident.observe('adminNoKeys');
  expect(evaluateOpsShadow(incident.snapshot(), { now: () => clock }).baseline).toBe('group_as_suspected_incident');
  clock += 601000;
  expect(incident.snapshot()).toBeNull();
});

it('surfaces only anonymous advisory overlap through the owner endpoint', async () => {
  const now = () => 1000;
  const incident = createIncidentCorrelationShadow({ now });
  ['adminNoKeys', 'adminHighFailureRate', 'adminQueueBacklog'].forEach(incident.observe);
  const review = vi.fn(async snap => evaluateOpsShadow(snap, { now }));
  const app = Fastify();
  app.addHook('onRequest', async req => { req.user = { role: req.headers.role }; });
  app.register(modelRecommendationRoutes, { incidentCorrelation: incident, review, shadowEnabled: true });
  const url = '/v1/models/gateway-routing/shadow/incident-correlation';
  try {
    const denied = await app.inject({ url, headers: { role: 'admin' } });
    expect(denied.statusCode).toBe(403);
    const result = await app.inject({ url, headers: { role: 'owner' } });
    expect(result.json()).toMatchObject({ id: 25, mode: 'shadow_only', baseline: 'group_as_suspected_incident' });
    expect(result.body).not.toMatch(/adminNoKeys|adminHighFailureRate|adminQueueBacklog/);
    expect(review.mock.lastCall[1]).toEqual({ compare: false });
  } finally { await app.close(); }
});
