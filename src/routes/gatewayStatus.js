import { config } from '../config.js';
import { getGatewayRequestStatus } from '../db/gatewayRequestStatus.js';
import { fastReadStatus } from '../gateway/fast/fastStore.js';

// The longest provider time of any profile. A request older than this plus a margin is reported as unresolved.
const LONGEST_PROVIDER_MS = 120_000;

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export async function gatewayStatusRoutes(fastify) {
  fastify.get('/v1/ai/requests/:requestId', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const user = request.user;
    if (user?.sessionVersion !== 'v2' || !user.email || !user.installationId || !user.product) {
      return reply.code(401).send({ code: 'UNAUTHORIZED', error: 'Installation session required' });
    }
    const { requestId } = request.params;
    if (!UUID.test(requestId)) {
      return reply.code(404).send({ code: 'NOT_FOUND', error: 'Request not found' });
    }
    try {
      // Requests served by the fast path live in Redis first and reach MongoDB through the queue.
      if (config.fastPathFor?.(user.email)) {
        const fast = await fastReadStatus({
          requestId: requestId.toLowerCase(), accountEmail: user.email, installationId: user.installationId,
          product: user.product, maxProviderMs: LONGEST_PROVIDER_MS,
        }).catch(() => null);
        if (fast) return fast;
      }
      const status = await getGatewayRequestStatus({
        requestId: requestId.toLowerCase(),
        accountEmail: user.email,
        installationId: user.installationId,
        product: user.product,
      });
      if (!status) return reply.code(404).send({ code: 'NOT_FOUND', error: 'Request not found' });
      return status;
    } catch {
      return reply.code(503).send({ code: 'GATEWAY_UNAVAILABLE', error: 'Status temporarily unavailable' });
    }
  });
}
