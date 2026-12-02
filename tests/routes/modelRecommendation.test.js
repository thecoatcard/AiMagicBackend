import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { modelRecommendationRoutes, recommendTaskModel } from '../../src/routes/modelRecommendation.js';

const route = { product: 'flow', operation: 'flow_cleanup', kind: 'generate' };
const models = ['gemini-embedding-2', 'gemini-3.5-flash-lite', 'gemini-3.1-pro'].map((id, i) => ({
  id, display_name: id, kinds: [i ? 'generate' : 'embed'],
}));

it('uses a typed decision over compatible options and releases the product lease', async () => {
  const lease = { credentialId: 'fixture' };
  const deps = { acquire: vi.fn(async () => lease), material: vi.fn(async () => 'key'), release: vi.fn(),
    decide: vi.fn(async () => ({ status: 200, data: { answers: { model: { type: 'choice', choice: 'option_0' } } } })) };
  expect(await recommendTaskModel(route, models, deps)).toBe(models[1].id);
  const payload = deps.decide.mock.calls[0][1];
  expect(payload.model).toBe('gemini-decision-1');
  expect(JSON.parse(payload.input)).toEqual(route);
  expect(Object.keys(payload.questions.model.criteria)).toEqual(['option_0', 'option_1']);
  expect(deps.acquire).toHaveBeenCalledWith({ product: 'flow', ttlMs: 20_000 });
  expect(deps.release).toHaveBeenCalledWith(lease);
  deps.decide.mockResolvedValue({ status: 200, data: { answers: { model: { type: 'choice', choice: 'outside' } } } });
  await expect(recommendTaskModel(route, models, deps)).rejects.toThrow('Decision unavailable');
  expect(deps.release).toHaveBeenCalledTimes(2);
  expect(await recommendTaskModel(route, models.slice(0, 1), deps)).toBeNull();
  expect(await recommendTaskModel(route, models.slice(0, 2), deps)).toBe(models[1].id);
  expect(deps.acquire).toHaveBeenCalledTimes(2);
});

it('requires owner, validates the task, and sanitizes upstream errors', async () => {
  const app = Fastify();
  const routing = { getRouting: vi.fn(async () => ({ imported: models, routes: [route] })) };
  const recommend = vi.fn(async () => { throw new Error('private-provider-error'); });
  app.addHook('onRequest', async request => { request.user = { role: request.headers.role }; });
  app.register(modelRecommendationRoutes, { routing, recommend });
  const send = (role, payload) => app.inject({ method: 'POST', url: '/v1/models/gateway-routing/recommend', headers: { role }, payload });
  try {
    const payload = { product: route.product, operation: route.operation };
    expect((await send('admin', payload)).statusCode).toBe(403);
    expect((await send('owner', { ...payload, prompt: 'unexpected' })).statusCode).toBe(400);
    expect(routing.getRouting).not.toHaveBeenCalled();
    expect((await send('owner', { ...payload, operation: 'unknown' })).statusCode).toBe(400);
    const failed = await send('owner', payload);
    expect(failed.statusCode).toBe(503);
    expect(failed.body).not.toContain('private-provider-error');
    recommend.mockResolvedValue(models[1].id);
    expect((await send('owner', payload)).json()).toEqual({ model: models[1].id });
  } finally { await app.close(); }
});
