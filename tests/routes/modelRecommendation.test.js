import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { modelRecommendationRoutes, recommendTaskModel } from '../../src/routes/modelRecommendation.js';

const route = { product: 'flow', operation: 'flow_cleanup', kind: 'generate' };
const models = ['gemini-embedding-2', 'gemini-3.5-flash-lite', 'gemini-3.1-pro'].map((id, i) => ({
  id, display_name: id, kinds: [i ? 'generate' : 'embed'],
}));

it('uses only the isolated key and requires a confident, coherent choice over compatible options', async () => {
  const key=vi.fn(()=> 'isolated-fixture-key');
  const valid={type:'choice',choice:'option_0',confidence:.8,probabilities:{option_0:.8,option_1:.2}};
  const deps={key,decide:vi.fn(async()=>({status:200,data:{answers:{model:valid}}}))};
  expect(await recommendTaskModel(route,models,deps)).toBe(models[1].id);
  expect(deps.decide.mock.calls[0][0]).toBe('isolated-fixture-key');
  const payload=deps.decide.mock.calls[0][1];
  expect(payload.model).toBe('gemini-decision-2'); expect(JSON.parse(payload.input)).toEqual(route);
  expect(Object.keys(payload.questions.model.criteria)).toEqual(['option_0','option_1']);
  for (const bad of [{choice:'outside'},{confidence:.1},{probabilities:{option_0:.2,option_1:.8}},{probabilities:{option_0:.9,option_1:.9}}]){
    deps.decide.mockResolvedValueOnce({status:200,data:{answers:{model:{...valid,...bad}}}});
    await expect(recommendTaskModel(route,models,deps)).rejects.toThrow('Decision unavailable');
  }
  expect(await recommendTaskModel(route,models.slice(0,1),deps)).toBeNull();
  expect(await recommendTaskModel(route,models.slice(0,2),deps)).toBeNull();
  key.mockReturnValue(null); await expect(recommendTaskModel(route,models,deps)).rejects.toThrow('Decision unavailable');
  expect(deps.decide).toHaveBeenCalledTimes(5);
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
