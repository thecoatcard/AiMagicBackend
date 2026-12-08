import { Writable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateApiKey } from '../../src/developer/apiKeys.js';
import { buildServer } from '../../src/server.js';

const capture = vi.hoisted(() => ({ log: '' }));
vi.mock('../../src/logging/loggerOptions.js', async importOriginal => {
  const { buildLoggerOptions } = await importOriginal();
  return {
    buildLoggerOptions: () => ({
      ...buildLoggerOptions({ env: 'production' }),
      stream: new Writable({
        write(chunk, _encoding, done) {
          capture.log += chunk.toString();
          done();
        },
      }),
    }),
  };
});

describe('routing error credential redaction', () => {
  let app;

  beforeAll(async () => {
    app = buildServer({ gateway: {} });
    await app.ready();
  });
  afterAll(() => app.close());
  beforeEach(() => { capture.log = ''; });

  it.each([
    { url: key => '/api/v1/' + key, safeUrl: '/api/v1/REDACTED' },
    { url: key => '/api/v1/unknown?key=' + key + '&mode=a%20b', safeUrl: '/api/v1/unknown?key=REDACTED&mode=a%20b' },
  ])('redacts credentials in the 404 response and every request log ($safeUrl)', async ({ url, safeUrl }) => {
    const credential = generateApiKey();
    const response = await app.inject({
      url: url(credential), headers: { authorization: 'Bearer ' + credential },
    });
    expect(response.statusCode).toBe(404);
    expect(response.body.includes(credential)).toBe(false);
    expect(capture.log.includes(credential)).toBe(false);
    const message = 'Route GET:' + safeUrl + ' not found';
    expect(response.json()).toEqual({ message, error: 'Not Found', statusCode: 404 });
    expect(capture.log).toContain('"msg":"' + message + '"');
  });

  it('preserves ordinary 404 text and log format', async () => {
    const url = '/missing/legacy?mode=a%20b&index=1';
    const message = 'Route GET:' + url + ' not found';
    const response = await app.inject(url);
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ message, error: 'Not Found', statusCode: 404 });
    const rows = capture.log.trim().split('\n').map(JSON.parse);
    expect(rows.map(({ msg }) => msg)).toEqual(['incoming request', message, 'request completed']);
    expect(rows[1].level).toBe(30);
  });

  const longSegment = 'x'.repeat(101);
  it.each([
    {
      url: key => '/api/v1/' + key + '/%oops', safePath: '/api/v1/REDACTED/%oops',
      status: 400, code: 'FST_ERR_BAD_URL', detail: 'is not a valid url component',
    },
    {
      url: key => '/v1/tools/' + longSegment + '-' + key,
      safePath: '/v1/tools/' + longSegment + '-REDACTED',
      status: 414, code: 'FST_ERR_MAX_PARAM_LENGTH', detail: 'is exceeding the max param length',
    },
  ])('redacts credentials in router errors ($code)', async ({ url, safePath, status, code, detail }) => {
    const credential = generateApiKey();
    const response = await app.inject(url(credential));
    expect(response.statusCode).toBe(status);
    expect(response.body.includes(credential)).toBe(false);
    expect(capture.log.includes(credential)).toBe(false);
    expect(response.json()).toEqual({
      error: 'Bad Request', code, message: "'" + safePath + "' " + detail, statusCode: status,
    });
  });
});
