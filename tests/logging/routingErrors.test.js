import { Writable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildServer } from '../../src/server.js';
import { safeRouterErrors } from '../../src/logging/routingErrors.js';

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

describe('routing errors use public messages', () => {
  let app;

  beforeAll(async () => {
    app = buildServer({ gateway: {} });
    await app.ready();
  });
  afterAll(() => app.close());
  beforeEach(() => { capture.log = ''; });

  it('returns and logs a generic 404 message while retaining HTTP shape', async () => {
    const response = await app.inject('/missing/fixture-route');
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ message: 'Route not found', error: 'Not Found', statusCode: 404 });
    const rows = capture.log.trim().split('\n').map(JSON.parse);
    expect(rows.map(({ msg }) => msg)).toEqual(['incoming request', 'Route not found', 'request completed']);
    expect(rows[1].level).toBe(30);
  });

  it.each([
    ['onBadUrl', 400, 'FST_ERR_BAD_URL', 'The request URL is invalid'],
    ['onMaxParamLength', 414, 'FST_ERR_MAX_PARAM_LENGTH', 'A URL path segment exceeds the maximum length'],
  ])('uses a static message for %s', (handler, status, code, message) => {
    const response = { writeHead: vi.fn(), end: vi.fn() };
    safeRouterErrors[handler]('opaque-fixture', {}, response);
    expect(response.writeHead).toHaveBeenCalledWith(status, expect.objectContaining({ 'Content-Type': 'application/json' }));
    expect(JSON.parse(response.end.mock.calls[0][0])).toEqual({ error: 'Bad Request', code, message, statusCode: status });
  });
});
