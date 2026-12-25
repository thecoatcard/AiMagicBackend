import { verifiedUsagePrincipal } from '../auth/usageIdentity.js';
import {
  InvalidGatewayUsageQuery,
  listGatewayUsageEvents,
  summarizeGatewayUsage,
} from '../db/gatewayUsageReads.js';

function usageHandler(acceptedQueryFields, read, validateIdentity) {
  return async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const denied=()=>reply.code(401).send({code:'IDENTITY_REAUTH_REQUIRED',error:'Verified installation identity required'});
    const principal=()=>verifiedUsagePrincipal(request,validateIdentity);
    const query = request.query ?? {};
    if (Object.keys(query).some(field => !acceptedQueryFields.includes(field))) {
      return reply.code(400).send({ code: 'INVALID_REQUEST', error: 'Invalid usage query' });
    }
    try {
      const live=await principal();if(!live)return denied();
      const result=await read({accountId:live.accountId,product:live.product},query);
      const current=await principal();if(!current||current.accountId!==live.accountId||current.installationId!==live.installationId||current.product!==live.product)return denied();
      return result;
    } catch (error) {
      if (error instanceof InvalidGatewayUsageQuery) {
        return reply.code(400).send({ code: 'INVALID_REQUEST', error: error.message });
      }
      return reply.code(503).send({ code: 'GATEWAY_UNAVAILABLE', error: 'Usage temporarily unavailable' });
    }
  };
}

export async function gatewayUsageRoutes(fastify,{validateIdentity}={}) {
  fastify.get('/v1/ai/usage', usageHandler(['from', 'to'], summarizeGatewayUsage,validateIdentity));
  fastify.get('/v1/ai/usage/events', usageHandler(['limit', 'cursor'], listGatewayUsageEvents,validateIdentity));
}
