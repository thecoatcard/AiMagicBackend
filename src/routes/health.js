import {projectReleaseIdentity} from '../release/releaseIdentity.js';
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

// Share both the command and its bounded outcome. A timed-out command must
// settle before a new one starts, so callers cannot stack hung I/O or timers.
function sharedHealthProbe(probe, timeoutMs) {
  let active;
  return () => {
    if (active) return active;
    const underlying = Promise.resolve().then(probe);
    let deadline;
    const result = Promise.race([
      underlying,
      new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error('Health probe timed out')), timeoutMs);
      }),
    ]).finally(() => clearTimeout(deadline));
    active = result;
    const clear = () => { if (active === result) active = undefined; };
    void underlying.then(clear, clear);
    return result;
  };
}

export async function healthRoutes(fastify, { isReady = () => true, probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  dependencyShadow = config.gatewayDecisionShadowEnabled ? dependencyIsolationShadow : null, releaseIdentity } = {}) {
  fastify.get('/health', async () => {
    return { status: 'ok' };
  });

  const redisProbe = sharedHealthProbe(() => getRedis().ping(), probeTimeoutMs);
  const mongoProbe = sharedHealthProbe(async () =>
    (await getDb()).command({ ping: 1 }, { timeoutMS: probeTimeoutMs }), probeTimeoutMs);

  fastify.get('/health/deep', async (request, reply) => {
    const [redis, mongo] = await Promise.allSettled([redisProbe(), mongoProbe()]);
    const redisStatus = redis.status === 'fulfilled' && redis.value === 'PONG' ? 'ok' : 'error';
    const mongoStatus = mongo.status === 'fulfilled' && mongo.value?.ok === 1 ? 'ok' : 'error';
    try { dependencyShadow?.health(redisStatus, mongoStatus); } catch { /* No change to probe status. */ }
    const healthy = redisStatus === 'ok' && mongoStatus === 'ok';
    reply.status(healthy ? 200 : 503);
    return { status: healthy ? 'ok' : 'degraded', redis: redisStatus, mongo: mongoStatus };
  });

  fastify.get('/health/ready', async (request, reply) => {
    const ready = isReady();
    reply.header('Cache-Control', 'no-store').code(ready ? 200 : 503);
    return { status: ready ? 'ready' : 'unavailable', release_identity:projectReleaseIdentity(releaseIdentity,request) };
  });
}
