import { Readable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { buildTestServer, makeToken } from './helpers/setup.js';
import { logRequest } from '../../src/db/logger.js';
import { getKey } from '../../src/redis/keyPool.js';
import { getBestModel } from '../../src/redis/modelHealth.js';
import { streamGenerateContent } from '../../src/services/gemini.js';
import { requestDuration, requestsTotal } from '../../src/metrics/index.js';
import { recordFailureRateTick } from '../../src/redis/systemConfig.js';
import { config } from '../../src/config.js';

const generate = (app, client) => app.inject({
  method: 'POST', url: '/v1/generate/stream',
  headers: { authorization: 'Bearer ' + makeToken(client === undefined ? {} : {client}) },
  payload: { prompt: 'Fixture notes', model: 'test-model' },
});
const provider = () => ({ status: 200, bodyStream: Readable.from([
  'data: {"candidates":[{"content":{"parts":[{"text":"Fixture response"}]},"finishReason":"STOP"}]}\n\n',
]) });

it('keeps signed streaming tool results on their explicit model and allows portable fallback', async () => {
  const app = await buildTestServer();
  const dispatch = vi.mocked(streamGenerateContent);
  dispatch.mockClear();
  const call = { id: 'call_1', name: 'lookup', args: {} };
  const send = (model, thoughtSignature) => app.inject({
    method: 'POST', url: '/v1/generate/stream',
    headers: { authorization: 'Bearer ' + makeToken({ client: 'coatcard' }) },
    payload: {
      model, thinkingBudget: 0,
      history: [{ role: 'user', text: 'lookup' }, { role: 'model', parts: [{ functionCall: call, thoughtSignature }] }],
      parts: [{ functionResponse: { id: call.id, name: call.name, response: { output: 'Z41' } } }],
      tools: [{ functionDeclarations: [{ name: call.name }] }],
    },
  });
  try {
    const missing = await send(undefined, 'native');
    expect(missing.statusCode).toBe(400);
    expect(missing.json().code).toBe('SIGNED_HISTORY_MODEL_REQUIRED');
    expect(dispatch).not.toHaveBeenCalled();
    dispatch.mockResolvedValueOnce({ status: 503 });
    expect((await send('test-model', 'native')).statusCode).toBe(503);
    expect(dispatch).toHaveBeenCalledTimes(1);
    dispatch.mockClear().mockResolvedValueOnce({ status: 503 }).mockResolvedValueOnce(provider());
    vi.mocked(getBestModel).mockResolvedValueOnce('fallback-1').mockResolvedValueOnce('test-model');
    const portable = await send(undefined, 'skip_thought_signature_validator');
    expect(portable.statusCode).toBe(200);
    expect(portable.body).toContain('Fixture response');
    expect(dispatch.mock.calls.map(args => args[1])).toEqual(['fallback-1', 'test-model']);
    expect(dispatch.mock.calls[1][3].parts[0].functionResponse.id).toBe(call.id);
  } finally { dispatch.mockReset(); await app.close(); }
});

it('OBS-15 assigns an opaque not-admitted receipt to a request validation failure, without a provider attempt', async () => {
  const app = await buildTestServer();
  vi.mocked(logRequest).mockClear();
  vi.mocked(streamGenerateContent).mockClear();
  try {
    const response = await app.inject({
      method: 'POST', url: '/v1/generate/stream',
      headers: { authorization: 'Bearer ' + makeToken({ client:'coatcard' }), 'x-request-id': 'client-supplied' },
      payload: { temperature:-1, parts:[{ text:'Fixture' }] },
    });
    expect(response.statusCode).toBe(400);
    expect(response.headers['x-request-id']).toMatch(/^[a-f0-9-]{36}$/i);
    expect(response.headers['x-generation-admission']).toBe('not-admitted');
    expect(streamGenerateContent).not.toHaveBeenCalled();
    expect(logRequest).not.toHaveBeenCalled();
  } finally { await app.close(); }
});

it('attributes completed legacy streaming only to a verified Coatcard session slot', async () => {
  const app = await buildTestServer();
  vi.mocked(logRequest).mockClear();
  vi.mocked(streamGenerateContent).mockImplementation(async () => provider());
  try {
    for (const client of ['coatcard', undefined, 'flow']) {
      const response = await generate(app, client);
      expect(response.statusCode).toBe(200);
      expect(response.headers['x-generation-admission']).toBe('admitted');
    }
    const rows = vi.mocked(logRequest).mock.calls.map(([entry]) => entry);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({client_product:'coatcard', user_email:'user@test.com', status:'success', latency_measured:true});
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
  const oldIdleDeadline = config.streamIdleTimeoutMs;
  config.streamIdleTimeoutMs = 5000;
  vi.mocked(recordFailureRateTick).mockClear();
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
    expect(recordFailureRateTick).toHaveBeenCalledOnce();
  } finally { config.streamIdleTimeoutMs = oldIdleDeadline; await app.close(); }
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


it('records observed sparse counters, actual text input and terminal timing together', async () => {
  const app = await buildTestServer();
  let begun, release;
  const headersReceived = new Promise(resolve => { begun = resolve; });
  const pause = new Promise(resolve => { release = resolve; });
  vi.mocked(logRequest).mockClear();
  vi.mocked(requestDuration.observe).mockClear();
  vi.mocked(requestsTotal.inc).mockClear();
  vi.mocked(streamGenerateContent).mockResolvedValueOnce({
    status: 200,
    bodyStream: Readable.from((async function* () {
      yield 'data: {"usageMetadata":{"promptTokenCount":12}}\n\n';
      begun();
      await pause;
      yield 'data: {"candidates":[{"content":{"parts":[{"text":"Fixture reply"}]},"finishReason":"STOP"}]}\n\n';
      yield 'data: {"usageMetadata":{"candidatesTokenCount":4}}\n\n';
    })()),
  });
  try {
    const pending = app.inject({
      method: 'POST', url: '/v1/generate/stream',
      headers: {authorization:'Bearer '+makeToken({client:'coatcard'})},
      payload: { parts: [{text:'One'}, {text:'Two'}], model:'test-model' },
    });
    await headersReceived;
    expect(requestDuration.observe).not.toHaveBeenCalled();
    expect(requestsTotal.inc).not.toHaveBeenCalledWith(expect.objectContaining({status:'success'}));
    release();
    const response = await pending;
    expect(response.statusCode).toBe(200);
    expect(logRequest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      status:'success', prompt_length:6, usage_metadata:{promptTokenCount:12,candidatesTokenCount:4},
    }));
    expect(requestDuration.observe).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({model:'test-model'}), vi.mocked(logRequest).mock.calls[0][0].latency_ms,
    );
  } finally { release(); await app.close(); }
});

it('does not call plain EOF successful but keeps observed tokens', async () => {
  const app = await buildTestServer();
  vi.mocked(logRequest).mockClear();
  vi.mocked(streamGenerateContent).mockResolvedValueOnce({
    status: 200,
    bodyStream: Readable.from([
      'data: {"candidates":[{"content":{"parts":[{"text":"Fixture partial"}]}}],"usageMetadata":{"promptTokenCount":7}}\n\n',
    ]),
  });
  try {
    expect((await generate(app, 'coatcard')).statusCode).toBe(200);
    expect(logRequest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      status:'error', usage_metadata:{promptTokenCount:7},
    }));
  } finally { await app.close(); }
});

it.each([true,false])('records only the first and last adapter dispatches, not an unused fallback (dispatch fallback=%s)', async sendFallback => {
  const app = await buildTestServer();
  const dispatch = vi.mocked(streamGenerateContent);
  dispatch.mockClear().mockResolvedValueOnce({status:503}).mockResolvedValueOnce(provider());
  vi.mocked(getBestModel).mockResolvedValueOnce('fallback-1');
  if (!sendFallback) vi.mocked(getKey).mockResolvedValueOnce('test-key').mockResolvedValueOnce(null);
  vi.mocked(logRequest).mockClear();
  try {
    const response = await generate(app, 'coatcard');
    expect(response.statusCode).toBe(sendFallback ? 200 : 503);
    expect(dispatch.mock.calls.map(call => call[1])).toEqual(sendFallback ? ['test-model','fallback-1'] : ['test-model']);
    expect(vi.mocked(logRequest)).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      model_routing:{
        requested_mode:'explicit', requested_model:'test-model', first_dispatched_model:'test-model',
        last_dispatched_model:sendFallback ? 'fallback-1' : 'test-model', dispatches:sendFallback ? 2 : 1,
      },
    }));
  } finally {
    dispatch.mockReset();
    await app.close();
  }
});

it('labels automatic routing without inventing a requested model', async () => {
  const app = await buildTestServer();
  vi.mocked(streamGenerateContent).mockResolvedValueOnce(provider());
  vi.mocked(logRequest).mockClear();
  try {
    const response = await app.inject({
      method:'POST', url:'/v1/generate/stream', headers:{authorization:'Bearer ' + makeToken({client:'coatcard'})},
      payload:{prompt:'Fixture notes'},
    });
    expect(response.statusCode).toBe(200);
    expect(vi.mocked(logRequest)).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      model_routing:{requested_mode:'automatic', requested_model:null,
        first_dispatched_model:'test-model', last_dispatched_model:'test-model', dispatches:1},
    }));
  } finally { await app.close(); }
});
