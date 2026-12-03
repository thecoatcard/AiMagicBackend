import { listApps } from '../services/appsCatalog.js';

export async function appsRoutes(fastify) {
  // GET /v1/apps: downloadable apps with every published version (read from GitHub releases, cached).
  fastify.get('/v1/apps', async () => ({ items: await listApps() }));
}
