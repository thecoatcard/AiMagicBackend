import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { analyticsRoutes } from '../../src/routes/analytics.js';

const rows = vi.hoisted(() => []);
vi.mock('../../src/db/client.js', () => ({
  getDb: async () => ({
    collection: () => ({
      find: () => ({ sort: () => ({ limit: () => ({ toArray: async () => rows }) }) }),
    }),
  }),
}));

it('exports quoted and multiline log fields as one CSV record', async () => {
  rows.push({ request_id: 'one', model: 'quoted "name",\nline' });
  const app = Fastify();
  app.addHook('preHandler', async request => { request.user = { role: 'owner' }; });
  await app.register(analyticsRoutes);
  try {
    const response = await app.inject('/v1/logs/export');
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('one,,"quoted ""name"",\nline",');
  } finally {
    await app.close();
  }
});
