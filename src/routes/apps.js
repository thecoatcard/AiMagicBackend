import { listApps } from '../services/appsCatalog.js';

export async function appsRoutes(fastify) {
  // GET /v1/apps: cached, bounded published release history with explicit coverage.
  fastify.get('/v1/apps', async (request) => {
    const items = await listApps();
    const failed=items.filter(a=>a.error).length; if(failed)request.log.warn({count:failed}, '[apps] release lookup failed');
    return { items };
  });
}

