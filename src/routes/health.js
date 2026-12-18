import { getRedis } from '../redis/client.js';
import { getDb } from '../db/client.js';
import { config } from '../config.js';
import { dependencyIsolationShadow } from '../gateway/dependencyIsolationShadow.js';

const DEFAULT_PROBE_TIMEOUT_MS = 2000;

export function settleHealthProbes(probes, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS) {
  return Promise.allSettled(probes.map(async probe => {
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(probe),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Health probe timed out')), timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }));
}

export async function healthRoutes(fastify, { probeTimeoutMs,
  dependencyShadow = config.gatewayDecisionShadowEnabled ? dependencyIsolationShadow : null } = {}) {
  fastify.get('/health', async () => {
    return { status: 'ok' };
  });

  fastify.get('/health/deep', async (request, reply) => {
    const [redis, mongo] = await settleHealthProbes([
      () => getRedis().ping(),
      async () => (await getDb()).command({ ping: 1 }),
    ], probeTimeoutMs);
    const redisStatus = redis.status === 'fulfilled' && redis.value === 'PONG' ? 'ok' : 'error';
    const mongoStatus = mongo.status === 'fulfilled' && mongo.value?.ok === 1 ? 'ok' : 'error';
    try { dependencyShadow?.health(redisStatus, mongoStatus); } catch { /* No change to probe status. */ }
    const healthy = redisStatus === 'ok' && mongoStatus === 'ok';
    reply.status(healthy ? 200 : 503);
    return { status: healthy ? 'ok' : 'degraded', redis: redisStatus, mongo: mongoStatus };
  });
}
