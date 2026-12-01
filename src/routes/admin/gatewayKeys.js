import { getGatewayKeyHealthCounts } from '../../db/credentials.js';

/**
 * Admin-only counts of gateway provider keys by health. Counts only: it never
 * returns key material, credential IDs, or per-key rows.
 */
export async function adminGatewayKeyRoutes(fastify) {
  fastify.get('/v1/admin/ai/keys/health', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      return { keys: await getGatewayKeyHealthCounts() };
    } catch (err) {
      request.log.error({ err }, '[admin] gateway key health read failed');
      return reply.code(503).send({ code: 'UNAVAILABLE', error: 'Key health is unavailable' });
    }
  });
}
