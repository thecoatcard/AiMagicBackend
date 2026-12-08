import Ajv2020 from 'ajv/dist/2020.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { config } from '../../src/config.js';
import { DEVELOPER_MODELS } from '../../src/developer/models.js';
import { buildServer } from '../../src/server.js';
import { getSystemConfigCached } from '../../src/redis/systemConfig.js';

vi.mock('../../src/redis/systemConfig.js', async original => ({
  ...await original(),
  getSystemConfigCached: vi.fn(async key => key === 'developer_api_enabled' ? '1' : null),
}));

const prefix = '/api/v1';
const inference = [];
const lookupKey = vi.fn();
const initialFlag = config.developerApiEnabled;
let app;
let ready = false;

beforeAll(async () => {
  config.developerApiEnabled = false;
  app = buildServer({ developerApi: { gateway: {}, lookupKey }, isReady: () => ready });
  app.addHook('onRoute', ({ method, url, schema }) => {
    if (url.startsWith(prefix + '/') && schema?.tags?.includes('OpenAI-compatible')) {
      for (const verb of [method].flat()) inference.push([verb.toLowerCase(), url]);
    }
  });
  await app.ready();
});

afterAll(async () => {
  config.developerApiEnabled = initialFlag;
  await app?.close();
});

async function readSpec() {
  const response = await app.inject(prefix + '/openapi.json');
  expect(response.statusCode).toBe(200);
  return response.json();
}

describe('Developer API documentation', () => {
  it('serves a machine-readable 3.1 document that lists all registered inference operations', async () => {
    const spec = await readSpec();
    expect(spec).toMatchObject({
      openapi: '3.1.0',
      info: { title: 'AiMagic API', version: '1.0.0' },
      servers: [{ url: '/' }],
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
    });
    expect(inference.length).toBeGreaterThan(0);
    expect(Object.entries(spec.paths).flatMap(([path, methods]) =>
      Object.keys(methods).map(method => [method, path]),
    )).toEqual(expect.arrayContaining(inference));
  });

  it('publishes bearer security and usable JSON request and response schemas', async () => {
    const { paths } = await readSpec();
    const validator = new Ajv2020({ strict: false });
    const requests = {
      [prefix + '/chat/completions']: {
        model: 'aimagic-fast', messages: [{ role: 'user', content: 'Hello' }],
      },
      [prefix + '/embeddings']: { model: 'aimagic-embed', input: ['Hello'] },
    };
    for (const [method, path] of inference) {
      const operation = paths[path][method];
      expect(operation.security).toEqual([{ bearerAuth: [] }]);
      if (method === 'get') {
        expect(operation.requestBody).toBeUndefined();
      } else {
        expect(operation.requestBody.required).toBe(true);
        const validate = validator.compile(operation.requestBody.content['application/json'].schema);
        expect(validate(requests[path])).toBe(true);
        expect(validate({})).toBe(false);
      }
      const success = validator.compile(operation.responses['200'].content['application/json'].schema);
      expect(success({})).toBe(false);
      const unauthorized = validator.compile(operation.responses['401'].content['application/json'].schema);
      expect(unauthorized({ error: {
        type: 'authentication_error', message: 'A valid Developer API key is required.', code: 'invalid_api_key', param: null,
      } })).toBe(true);
    }
    expect(paths[prefix + '/chat/completions'].post.responses['200'].content['text/event-stream'].schema)
      .toMatchObject({ type: 'string' });
  });

  it('serves equivalent JSON and YAML attachments with wildcard CORS', async () => {
    const origin = 'https://docs.example.test';
    const json = await app.inject({ url: prefix + '/openapi.json', headers: { origin } });
    const yaml = await app.inject({ url: prefix + '/openapi.yaml', headers: { origin } });
    expect(json.statusCode).toBe(200);
    expect(yaml.statusCode).toBe(200);
    expect(json.headers['content-type']).toMatch(/^application\/json(?:;|$)/);
    expect(json.headers['content-disposition']).toBe('attachment; filename="openapi.json"');
    expect(yaml.headers['content-type']).toMatch(/^application\/yaml(?:;|$)/);
    expect(yaml.headers['content-disposition']).toBe('attachment; filename="openapi.yaml"');
    for (const response of [json, yaml]) expect(response.headers['access-control-allow-origin']).toBe('*');
    const { parse } = await import('yaml');
    expect(parse(yaml.body)).toEqual(json.json());
  });

  it('keeps console, admin and download routes out of the specification', async () => {
    const { paths } = await readSpec();
    expect(Object.keys(paths).sort()).toEqual([...new Set(inference.map(([, path]) => path))].sort());
  });

  it('downloads a Markdown guide that describes every public alias and its limits', async () => {
    const guide = await app.inject(prefix + '/guide.md');
    expect(guide.statusCode).toBe(200);
    expect(guide.headers['content-type']).toMatch(/^text\/markdown(?:;|$)/);
    expect(guide.headers['content-disposition']).toBe('attachment; filename="guide.md"');
    for (const [alias, { contract, gatewayModel }] of Object.entries(DEVELOPER_MODELS)) {
      const row = guide.body.split('\n').find(line => line.startsWith('| `' + alias + '` |'));
      expect(row, alias).toBeDefined();
      for (const limit of Object.values(contract).filter(value => typeof value === 'number')) {
        expect(row).toContain(limit.toLocaleString('en-US'));
      }
      expect(guide.body).not.toContain(gatewayModel);
    }
  });

  it('serves all downloads without a key while inference is disabled or starting', async () => {
    const docs = ['/openapi.json', '/openapi.yaml', '/guide.md'];
    for (const [enabled, startupReady, status] of [[false, true, 404], [true, false, 503], [true, true, 401]]) {
      config.developerApiEnabled = enabled;
      ready = startupReady;
      for (const path of docs) expect((await app.inject(prefix + path)).statusCode).toBe(200);

      getSystemConfigCached.mockClear();
      const models = await app.inject({ url: prefix + '/models', headers: { origin: config.corsOrigins[0] } });
      expect(models.statusCode).toBe(status);
      if (!enabled || !startupReady) expect(getSystemConfigCached).not.toHaveBeenCalled();
      expect(models.headers['access-control-allow-origin']).toBeUndefined();
    }
    expect(lookupKey).not.toHaveBeenCalled();
  });
});
