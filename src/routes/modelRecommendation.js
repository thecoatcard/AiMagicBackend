import { requireOwner } from '../auth/roles.js';
import { acquireGatewayCredential, getActiveCredentialMaterial, releaseGatewayCredential } from '../db/credentials.js';
import { modelRouting } from '../gateway/modelRouting.js';
import { requestGeminiDecision } from '../services/gemini.js';

// Only owner-approved task and catalog metadata reach the Decisions API.
export async function recommendTaskModel(route, candidates, {
  acquire = acquireGatewayCredential, material = getActiveCredentialMaterial,
  release = releaseGatewayCredential, decide = requestGeminiDecision,
} = {}) {
  const options = candidates.filter(candidate => candidate.kinds.includes(route.kind));
  if (options.length <= 1) return options[0]?.id ?? null;
  if (options.length > 255) throw new Error('Too many decision options');
  const choices = new Map(options.map((model, index) => ['option_' + index, model]));
  const lease = await acquire({ product: route.product, ttlMs: 20_000 });
  if (!lease) throw new Error('Decision unavailable');
  try {
    const key = await material(lease.credentialId, { lease });
    if (!key) throw new Error('Decision unavailable');
    const { status, data } = await decide(key, {
      model: 'gemini-decision-1',
      input: JSON.stringify({ product: route.product, operation: route.operation, kind: route.kind }),
      questions: { model: { type: 'choice',
        instructions: 'Choose a model suitable for this task. Prioritize low latency for cleanup, commands, chat and live speech. For solving and complex answers, prioritize reasoning quality. Prefer stable models when comparable.',
        criteria: Object.fromEntries(Array.from(choices, ([name, model]) => [name, model.id + ' (' + model.display_name + ')'])),
      } },
    });
    const answer = data?.answers?.model;
    if (status !== 200 || answer?.type !== 'choice' || !choices.has(answer.choice)) throw new Error('Decision unavailable');
    return choices.get(answer.choice).id;
  } finally { await release(lease); }
}

export async function modelRecommendationRoutes(app, { routing = modelRouting, recommend = recommendTaskModel } = {}) {
  app.post('/v1/models/gateway-routing/recommend', { preHandler: requireOwner, bodyLimit: 1024 }, async (request, reply) => {
    const body = request.body;
    if (!body || Object.keys(body).length !== 2 || typeof body.product !== 'string' || typeof body.operation !== 'string') {
      return reply.code(400).send({ error: 'Provide product and operation' });
    }
    try {
      const { imported, routes } = await routing.getRouting();
      const route = routes.find(r => r.product === body.product && r.operation === body.operation);
      if (!route) return reply.code(400).send({ error: 'Unknown gateway task' });
      return { model: await recommend(route, imported) };
    } catch {
      return reply.code(503).send({ error: 'Model recommendation unavailable' });
    }
  });
}
