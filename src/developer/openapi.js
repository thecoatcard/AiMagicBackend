import { readFile } from 'node:fs/promises';
import { stringify } from 'yaml';

export const developerOpenApiOptions = {
  openapi: {
    openapi: '3.1.0',
    info: { title: 'AiMagic API', version: '1.0.0' },
    servers: [{ url: '/' }],
    components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
  },
  hideUntagged: true,
  transform: ({ schema, url }) => ({
    schema: url.startsWith('/api/v1/') ? schema : { ...schema, hide: true },
    url,
  }),
};

export async function developerOpenApiRoutes(fastify) {
  const guide = await readFile(new URL('../../docs/api/GUIDE.md', import.meta.url), 'utf8');
  const downloads = [
    ['openapi.json', 'application/json; charset=utf-8', () => fastify.swagger()],
    ['openapi.yaml', 'application/yaml', () => stringify(fastify.swagger())],
    ['guide.md', 'text/markdown; charset=utf-8', () => guide],
  ];

  for (const [filename, contentType, getBody] of downloads) {
    fastify.get('/' + filename, async (_request, reply) => {
      reply.type(contentType).header('Content-Disposition', 'attachment; filename="' + filename + '"');
      return getBody();
    });
  }
}
