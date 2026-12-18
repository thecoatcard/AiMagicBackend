import { getGatewayKeyHealthCounts } from '../../db/credentials.js';
import { config } from '../../config.js';
import { keyRing } from '../../gateway/fast/keyRing.js';
import { peakCapacityShadow } from '../../gateway/peakCapacityShadow.js';

/**
 * Admin-only counts of gateway provider keys by health. Counts only: it never
 * returns key material, credential IDs, or per-key rows.
 */
export async function adminGatewayKeyRoutes(fastify, { peakShadow = config.gatewayDecisionShadowEnabled ? peakCapacityShadow : null } = {}) {
  fastify.get('/v1/admin/ai/keys/health', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      const keys = await getGatewayKeyHealthCounts();
      try { peakShadow?.pool(keys); } catch { /* No change to the key health read. */ }
      return { keys, replicaHealthWrites: keyRing.healthPersistence() };
    } catch (err) {
      request.log.error({ err }, '[admin] gateway key health read failed');
      return reply.code(503).send({ code: 'UNAVAILABLE', error: 'Key health is unavailable' });
    }
  });
}
