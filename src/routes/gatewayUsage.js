import {
  InvalidGatewayUsageQuery,
  listGatewayUsageEvents,
  summarizeGatewayUsage,
} from '../db/gatewayUsageReads.js';

function usageHandler(acceptedQueryFields, read) {
  return async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const user = request.user;
    if (user?.sessionVersion !== 'v2' || !user.email || !user.installationId || !user.product) {
      return reply.code(401).send({ code: 'UNAUTHORIZED', error: 'Installation session required' });
    }
    const query = request.query ?? {};
    if (Object.keys(query).some(field => !acceptedQueryFields.includes(field))) {
      return reply.code(400).send({ code: 'INVALID_REQUEST', error: 'Invalid usage query' });
    }
    try {
      return await read({ accountEmail: user.email, product: user.product }, query);
    } catch (error) {
      if (error instanceof InvalidGatewayUsageQuery) {
        return reply.code(400).send({ code: 'INVALID_REQUEST', error: error.message });
      }
      return reply.code(503).send({ code: 'GATEWAY_UNAVAILABLE', error: 'Usage temporarily unavailable' });
    }
  };
}

export async function gatewayUsageRoutes(fastify) {
  fastify.get('/v1/ai/usage', usageHandler(['from', 'to'], summarizeGatewayUsage));
  fastify.get('/v1/ai/usage/events', usageHandler(['limit', 'cursor'], listGatewayUsageEvents));
}
