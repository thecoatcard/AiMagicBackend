import { listApps } from '../services/appsCatalog.js';

export async function appsRoutes(fastify) {
  // GET /v1/apps: cached, bounded published release history with explicit coverage.
  fastify.get('/v1/apps', async (request) => {
    const items = await listApps();
    for (const a of items) if (a.error) request.log.warn({ app: a.id, repo: a.repo, error: a.error }, '[apps] release lookup failed');
    return { items };
  });
}
