import { timingSafeEqual } from 'node:crypto';
import { registry } from '../metrics/index.js';
import { config } from '../config.js';

export async function metricsRoutes(fastify) {
  fastify.get('/v1/metrics', async (request, reply) => {
    reply.header('Content-Type', registry.contentType);
    return registry.metrics();
  });
}

// Prometheus uses a dedicated bearer token so the owner-authenticated metrics
// route stays protected by the normal JWT and role hooks.
export async function prometheusMetricsRoutes(fastify, { token = config.prometheusScrapeToken } = {}) {
  fastify.get('/internal/metrics', async (request, reply) => {
    const authorization = request.headers.authorization || '';
    const supplied = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    const expectedBytes = Buffer.from(token);
    const suppliedBytes = Buffer.from(supplied);
    const authorized = token.length > 0
      && expectedBytes.length === suppliedBytes.length
      && timingSafeEqual(expectedBytes, suppliedBytes);

    if (!authorized) {
      return reply.code(token ? 401 : 503).send({ error: token ? 'Unauthorized' : 'Metrics scrape authentication is not configured' });
    }

    reply.header('Content-Type', registry.contentType);
    return registry.metrics();
  });
}
