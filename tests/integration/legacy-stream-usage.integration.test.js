import { Readable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { buildTestServer, makeToken } from './helpers/setup.js';
import { logRequest } from '../../src/db/logger.js';
import { streamGenerateContent } from '../../src/services/gemini.js';
import { recordSuccess } from '../../src/redis/modelHealth.js';
import { recordKeySuccess, returnKey } from '../../src/redis/keyPool.js';
import { requestsTotal } from '../../src/metrics/index.js';

let app;
beforeAll(async () => { app = await buildTestServer(); });
afterAll(async () => app.close());
beforeEach(() => {
  vi.mocked(logRequest).mockClear();
  vi.mocked(streamGenerateContent).mockReset();
  for (const mock of [recordSuccess, recordKeySuccess, returnKey, requestsTotal.inc]) vi.mocked(mock).mockClear();
});

async function expectOutcome(status) {
  expect(logRequest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status, operation: 'generation' }));
  expect(requestsTotal.inc).toHaveBeenCalledExactlyOnceWith({ model: 'test-model', status });
  expect(returnKey).toHaveBeenCalledExactlyOnceWith('test-key');
  if (status === 'success') {
    await vi.waitFor(() => expect(recordSuccess).toHaveBeenCalledExactlyOnceWith('test-model', expect.any(Number)));
    expect(recordKeySuccess).toHaveBeenCalledOnce();
  } else {
    expect(recordSuccess).not.toHaveBeenCalled();
    expect(recordKeySuccess).not.toHaveBeenCalled();
  }
}

function call() {
  return app.inject({ method: 'POST', url: '/v1/generate/stream',
    headers: { authorization: 'Bearer ' + makeToken() }, payload: { prompt: 'test', model: 'test-model' } });
}
function* split(body) {
  const data = Buffer.from(body);
  const widths = [1, 7, 2, 13, 1, 3, 19];
  for (let cursor = 0, index = 0; cursor < data.length; index++) {
    const width = widths[index % widths.length];
    yield data.subarray(cursor, cursor + width);
    cursor += width;
  }
}

it('forwards busy SSE unchanged while logging only the last genuine cumulative token snapshot', async () => {
  const emoji = String.fromCodePoint(0x1f609);
  const frame = value => 'data: ' + JSON.stringify(value) + '\r\n\r\n';
  const text = frame({ candidates: [{ content: { parts: [{ text: emoji + ' usageMetadata text' }] } }] });
  const snapshot = frame({ usageMetadata: { promptTokenCount: 14, totalTokenCount: 16, privateData: 'do not store' } });
  const last = 'data: {"candidates":[],\r\ndata: "usageMetadata":{"promptTokenCount":0,"candidatesTokenCount":3,"totalTokenCount":20,\r\n'
    + 'data: "thoughtsTokenCount":-5,"cachedContentTokenCount":"4","raw":"private output"}}\r\n\r\n';
  const forged = frame({ candidates: [{ usageMetadata: { totalTokenCount: 900 } }] });
  const wire = text.repeat(64) + snapshot + text.repeat(64) + last + forged + 'data: [DONE]\r\n\r\n';
  vi.mocked(streamGenerateContent).mockResolvedValueOnce({ status: 200, bodyStream: Readable.from(split(wire)) });
  const response = await call();
  expect(response.statusCode).toBe(200);
  expect(response.rawPayload).toEqual(Buffer.from(': ok\n\n' + wire));
  expect(logRequest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    status: 'success', usage_metadata: { promptTokenCount: 0, candidatesTokenCount: 3, totalTokenCount: 20 },
  }));
  expect(streamGenerateContent).toHaveBeenCalledOnce();
  await expectOutcome('success');
});

it('reports text-only early EOF without changing the provider prefix or inventing usage', async () => {
  const wire = 'data: {"candidates":[{"content":{"parts":[{"text":"hello"}]}}]}\n\n';
  vi.mocked(streamGenerateContent).mockResolvedValueOnce({ status: 200, bodyStream: Readable.from(split(wire)) });
  const response = await call();
  expect(response.statusCode).toBe(200);
  expect(response.body.startsWith(': ok\n\n' + wire)).toBe(true);
    const suffix = response.body.slice(6 + wire.length);
    const terminal = suffix.trim().match(/^data: (.+)$/);
    expect(terminal).not.toBeNull();
    expect(JSON.parse(terminal[1])).toMatchObject({ code: 'STREAM_ERROR', request_id: expect.any(String) });
  await expectOutcome('error');
  expect(vi.mocked(logRequest).mock.calls[0][0]).not.toHaveProperty('usage_metadata');
});

it.each(['STOP', 'MAX_TOKENS'])('records a genuine %s finish reason as success even without DONE', async finishReason => {
  const wire = 'data: {"candidates":[{"content":{"parts":[{"text":"fixture output"}]},"finishReason":"' + finishReason + '"}]}\n\n'
    + 'data: {"usageMetadata":{"totalTokenCount":17}}\n\n';
  vi.mocked(streamGenerateContent).mockResolvedValueOnce({ status: 200, bodyStream: Readable.from(split(wire)) });
  const response = await call();
  expect(response.statusCode).toBe(200);
  expect(response.body).toBe(': ok\n\n' + wire);
  await expectOutcome('success');
  expect(vi.mocked(logRequest).mock.calls[0][0].usage_metadata).toEqual({ totalTokenCount: 17 });
});

it.each([
  ['empty stream', ''],
  ['comment-only stream', ': hello\n\n'],
  ['DONE without provider content', 'data: [DONE]\n\n'],
  ['usage-only followed by DONE', 'data: {"usageMetadata":{"totalTokenCount":2}}\n\ndata: [DONE]\n\n'],
  ['STOP without output', 'data: {"candidates":[{"finishReason":"STOP"}]}\n\ndata: {"usageMetadata":{"totalTokenCount":17}}\n\n'],
  ['MAX_TOKENS without output', 'data: {"candidates":[{"finishReason":"MAX_TOKENS"}]}\n\ndata: {"usageMetadata":{"totalTokenCount":17}}\n\n'],
  ['broken terminal JSON', 'data: {"candidates":[{"finishReason":"STOP"'],
  ['wrong terminal shape', 'data: {"finishReason":"STOP","candidates":[]}\n\n'],
  ['provider refusal followed by DONE', 'data: {"candidates":[{"finishReason":"SAFETY"}]}\n\ndata: [DONE]\n\n'],
  ['error after otherwise valid finish reason', 'data: {"candidates":[{"content":{"parts":[{"text":"fixture"}]},"finishReason":"STOP"}]}\n\ndata: {"error":"fixture"}\n\n'],
])('does not record success for %s and preserves the provider prefix before the terminal error', async (_case, wire) => {
  vi.mocked(streamGenerateContent).mockResolvedValueOnce({ status: 200, bodyStream: Readable.from(split(wire)) });
  const response = await call();
  expect(response.statusCode).toBe(200);
  expect(response.body.startsWith(': ok\n\n' + wire)).toBe(true);
    const suffix = response.body.slice(6 + wire.length);
    const terminal = suffix.trim().match(/^data: (.+)$/);
    expect(terminal).not.toBeNull();
    expect(JSON.parse(terminal[1])).toMatchObject({ code: 'STREAM_ERROR', request_id: expect.any(String) });
  await expectOutcome('error');
  expect(streamGenerateContent).toHaveBeenCalledOnce();
});

it('logs completed observed metadata but does not promote an incomplete frame on upstream error', async () => {
  const stream = Readable.from((async function* () {
    yield Buffer.from('data: {"usageMetadata":{"totalTokenCount":7}}\n\n');
    yield Buffer.from('data: {"usageMetadata":{"totalTokenCount":99}}');
    throw new Error('synthetic upstream error');
  })());
  vi.mocked(streamGenerateContent).mockResolvedValueOnce({ status: 200, bodyStream: stream });
  const response = await call();
  expect(response.statusCode).toBe(200);
  expect(response.body).toContain('STREAM_ERROR');
  expect(logRequest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    status: 'error', usage_metadata: { totalTokenCount: 7 },
  }));
  await expectOutcome('error');
});
