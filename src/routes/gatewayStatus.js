import { getGatewayRequestStatus } from '../db/gatewayRequestStatus.js';
import { fastReadStatus } from '../gateway/fast/fastStore.js';

import { projectGatewayStatus } from '../gateway/requestStatusPolicy.js';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export async function gatewayStatusRoutes(fastify, { profiles, now = Date.now } = {}) {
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
      const identity = { requestId: requestId.toLowerCase(), accountEmail: user.email,
        installationId: user.installationId, product: user.product };
      // Run the independent reads concurrently, but a majority-read durable
      // terminal receipt already wins unconditionally. Do not wait on Redis
      // for information that cannot change this response. Both promises must
      // settle safely even if the authoritative one completes first.
      const settled = read => Promise.resolve().then(read).then(
        value => ({ status: 'fulfilled', value }), reason => ({ status: 'rejected', reason }));
      const durableRead = settled(() => getGatewayRequestStatus(identity));
      const transientRead = settled(() => fastReadStatus(identity));
      const durable = await durableRead;
      const fromMongo = durable.status === 'fulfilled' ? durable.value : null;
      const finished = entry => entry && ['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNRESOLVED'].includes(entry.state);
      if (finished(fromMongo)) return projectGatewayStatus(fromMongo, user.product, { profiles, now: now() });
      const transient = await transientRead;
      const fromRedis = transient.status === 'fulfilled' ? transient.value : null;
      const lastSeen = entry => new Date(entry?.updated_at ?? entry?.created_at ?? 0).getTime();
      const pending = fromMongo && fromRedis && lastSeen(fromRedis) > lastSeen(fromMongo) ? fromRedis : fromMongo ?? fromRedis;
      const status = finished(fromRedis) ? fromRedis : pending;
      if (!status) {
        if (durable.status === 'rejected' || transient.status === 'rejected') return reply.code(503).send({
          code: 'GATEWAY_UNAVAILABLE', error: 'Status temporarily unavailable',
        });
        return reply.code(404).send({ code: 'NOT_FOUND', error: 'Request not found' });
      }
      return projectGatewayStatus(status, user.product, { profiles, now: now() });
    } catch {
      return reply.code(503).send({ code: 'GATEWAY_UNAVAILABLE', error: 'Status temporarily unavailable' });
    }
  });
}
