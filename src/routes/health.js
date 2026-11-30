import { getRedis } from '../redis/client.js';
import { getDb } from '../db/client.js';

export async function healthRoutes(fastify) {
  fastify.get('/health', async () => {
    return { status: 'ok' };
  });

  fastify.get('/health/deep', async (request, reply) => {
    const [redis, mongo] = await Promise.allSettled([
      Promise.resolve().then(() => getRedis().ping()),
      getDb().then(db => db.command({ ping: 1 })),
    ]);
    const redisStatus = redis.status === 'fulfilled' ? 'ok' : 'error';
    const mongoStatus = mongo.status === 'fulfilled' && mongo.value?.ok === 1 ? 'ok' : 'error';
    const healthy = redisStatus === 'ok' && mongoStatus === 'ok';
    reply.status(healthy ? 200 : 503);
    return { status: healthy ? 'ok' : 'degraded', redis: redisStatus, mongo: mongoStatus };
  });
}
