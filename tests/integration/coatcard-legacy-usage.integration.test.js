import { Readable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { buildTestServer, makeToken } from './helpers/setup.js';
import { logRequest } from '../../src/db/logger.js';
import { getKey } from '../../src/redis/keyPool.js';
import { streamGenerateContent } from '../../src/services/gemini.js';

const generate = (app, client) => app.inject({
  method: 'POST', url: '/v1/generate/stream',
  headers: { authorization: 'Bearer ' + makeToken(client === undefined ? {} : {client}) },
  payload: { prompt: 'Fixture notes', model: 'test-model' },
});
const provider = () => ({ status: 200, bodyStream: Readable.from([
  'data: {"candidates":[{"content":{"parts":[{"text":"Fixture response"}]},"finishReason":"STOP"}]}\n\n',
]) });

it('attributes completed legacy streaming only to a verified Coatcard session slot', async () => {
  const app = await buildTestServer();
  vi.mocked(logRequest).mockClear();
  vi.mocked(streamGenerateContent).mockImplementation(async () => provider());
  try {
    for (const client of ['coatcard', undefined, 'flow']) {
      expect((await generate(app, client)).statusCode).toBe(200);
    }
    const rows = vi.mocked(logRequest).mock.calls.map(([entry]) => entry);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({client_product:'coatcard', user_email:'user@test.com', status:'success'});
    expect(rows[1]).not.toHaveProperty('client_product');
    expect(rows[2]).not.toHaveProperty('client_product');
    expect(new Set(rows.map(row => row.request_id)).size).toBe(3);
  } finally { await app.close(); }
});

it('preserves legacy terminal error lineage without reporting extra attempts', async () => {
  const app = await buildTestServer();
  vi.mocked(logRequest).mockClear();
  vi.mocked(getKey).mockResolvedValueOnce(null);
  try {
    const result = await generate(app, 'coatcard');
    expect(result.statusCode).toBe(503);
    expect(vi.mocked(logRequest)).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      request_id: result.json().request_id, client_product:'coatcard', status:'error',
    }));
  } finally { await app.close(); }
});

it.each([
  ['STREAM_ERROR', 'Stream interrupted before completion'],
  ['STREAM_IDLE_TIMEOUT', 'Stream stalled: no data received from provider'],
])('returns fixed safe text and the opaque request ID after %s', async (code, copy) => {
  const app = await buildTestServer();
  const marker = 'ordinary provider diagnostic fixture';
  vi.mocked(logRequest).mockClear();
  vi.mocked(streamGenerateContent).mockResolvedValueOnce({
    status: 200,
    bodyStream: Readable.from((async function* () {
      yield 'data: {"candidates":[{"content":{"parts":[{"text":"Fixture reply"}]}}]}\n\n';
      await new Promise(resolve => setImmediate(resolve));
      throw Object.assign(new Error(marker), {code});
    })()),
  });
  try {
    const response = await generate(app, 'coatcard');
    expect(response.statusCode).toBe(200);
    const requestId = response.headers['x-request-id'];
    expect(typeof requestId).toBe('string');
    expect(response.body).not.toContain(marker);
    expect(response.body).toContain(JSON.stringify({error:copy, code, request_id:requestId}));
    expect(vi.mocked(logRequest)).toHaveBeenCalledWith(expect.objectContaining({request_id:requestId, status:'error'}));
  } finally { await app.close(); }
});

it('keeps the product coverage route unavailable to ordinary users', async () => {
  const app = await buildTestServer();
  try {
    const response = await app.inject({
      url:'/v1/admin/ai/usage?product=coatcard',
      headers:{authorization:'Bearer ' + makeToken({client:'coatcard'})},
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).not.toHaveProperty('product_coverage');
  } finally { await app.close(); }
});
