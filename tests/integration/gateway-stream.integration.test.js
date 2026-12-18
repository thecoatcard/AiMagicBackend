import { once } from 'node:events';
import { request } from 'node:http';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeToken } from './helpers/setup.js';
import { streamGenerateContent } from '../../src/services/gemini.js';

const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
  getActiveInstallation: vi.fn(),
  material: vi.fn(),
}));

vi.mock('../../src/gateway/executeGatewayRequest.js', () => ({ executeGatewayRequest: mocks.execute }));
vi.mock('../../src/db/credentials.js', async importOriginal => ({
  ...await importOriginal(),
  getActiveCredentialMaterial: mocks.material,
}));
vi.mock('../../src/db/installations.js', async importOriginal => ({
  ...await importOriginal(),
  getActiveInstallation: mocks.getActiveInstallation,
}));

import { createGeminiStreamDispatch } from '../../src/gateway/geminiStreamAdapter.js';

const requestId = '7eb7fae2-ad22-4106-831a-8a4945814aa2';
const credentialId = 'dcb3fcb8-6dfa-4b5e-abe0-2c9b358dba9b';
const secret = 'fixture-provider-credential';
const operation = 'chat_stream';
const profiles = {
  web: {
    [operation]: { kind: 'stream', models: ['chat'], tools: [] },
    chat_text: { models: ['chat'], tools: [] },
  },
};
const payload = { operation, model: 'chat', input: { text: 'Fixture prompt' } };
const baseLimits = { maxEvents: 50, maxEventBytes: 4096, maxStreamBytes: 64 * 1024, drainTimeoutMs: 300 };
let limits;
const prepareStream = vi.fn();
let app;
let disabledApp;
let address;
const open = [];

const line = (text, extra = {}) => `data: ${JSON.stringify({
  candidates: [{ content: { parts: [{ text }] }, ...(extra.finishReason && { finishReason: extra.finishReason }) }],
  ...(extra.usageMetadata && { usageMetadata: extra.usageMetadata }),
})}\n\n`;

function token() {
  return makeToken({
    email: 'user@test.com', product: 'web', installation_id: 'web-installation', typ: 'gateway_access_v2',
  }, { audience: 'gateway' });
}

// Mirrors the executor contract: dispatch outcomes map to results, and an
// abort after dispatch is ambiguous.
function fakeExecute({ dispatch, signal }) {
  const interrupted = new Promise(resolve => signal.addEventListener('abort', () => resolve(null), { once: true }));
  const run = dispatch({ requestId, credentialId, signal }).catch(() => ({ status: 'UNRESOLVED' }));
  return Promise.race([run, interrupted]).then(outcome => {
    if (outcome?.status === 'SUCCEEDED') return { status: 'succeeded', requestId, usage: outcome.usage ?? undefined,
      ...(outcome.finishReason && { finishReason: outcome.finishReason }) };
    if (outcome?.status === 'FAILED') return { status: 'failed', requestId };
    return { status: 'unresolved', requestId };
  });
}

function parseEvents(text) {
  return text.split('\n\n').filter(block => block.includes('event:')).map(block => {
    const fields = Object.fromEntries(block.split('\n').map(row => [row.slice(0, row.indexOf(':')), row.slice(row.indexOf(': ') + 2)]));
    return { id: Number(fields.id), type: fields.event, data: JSON.parse(fields.data) };
  });
}

function connect({ body = payload, key = 'stream-1', auth = token() } = {}) {
  const text = JSON.stringify(body);
  const client = request(`${address}/v1/ai/stream`, {
    agent: false,
    method: 'POST',
    signal: AbortSignal.timeout(10000),
    headers: {
      ...(auth && { authorization: `Bearer ${auth}` }),
      ...(key && { 'idempotency-key': key }),
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(text),
    },
  });
  client.on('error', () => {});
  open.push(client);
  const responded = once(client, 'response').then(([response]) => response);
  responded.catch(() => {});
  client.end(text);
  return { client, responded };
}

async function collect(options) {
  const { responded } = connect(options);
  const response = await responded;
  let text = '';
  response.setEncoding('utf8');
  for await (const chunk of response) text += chunk;
  return { response, text };
}

function provider(body, status = 200) {
  vi.mocked(streamGenerateContent).mockResolvedValueOnce({ status, bodyStream: body });
}

function endedBody(...chunks) {
  const body = new PassThrough();
  for (const chunk of chunks) body.write(chunk);
  body.end();
  return body;
}

beforeAll(async () => {
  const { buildServer } = await import('../../src/server.js');
  app = buildServer({ gateway: { profiles, prepareStream } });
  disabledApp = buildServer();
  await Promise.all([app.ready(), disabledApp.ready()]);
  address = await app.listen({ host: '127.0.0.1', port: 0 });
});

beforeEach(() => {
  limits = { ...baseLimits };
  mocks.getActiveInstallation.mockReset().mockResolvedValue({
    installation_id: 'web-installation', account_email: 'user@test.com', product: 'web',
  });
  mocks.material.mockReset().mockResolvedValue(secret);
  mocks.execute.mockReset().mockImplementation(fakeExecute);
  vi.mocked(streamGenerateContent).mockReset();
  prepareStream.mockReset().mockImplementation(async () => ({
    credentialId,
    reservation: { limits: { requests: 1, tokens: 1, concurrent: 1 } },
    maxProviderMs: 5000,
    limits,
    createDispatch: createGeminiStreamDispatch({
      providerModel: 'gemini-2.5-flash', text: 'Fixture prompt', maxOutputTokens: 64,
      maxUpstreamBytes: 8 * 1024 * 1024, maxLineBytes: 128 * 1024,
    }),
  }));
});

afterAll(async () => {
  for (const client of open) client.destroy();
  await Promise.all([app?.close(), disabledApp?.close()]);
});

describe('POST /v1/ai/stream gate', () => {
  it('stays disabled on the default server', async () => {
    const res = await disabledApp.inject({
      method: 'POST',
      url: '/v1/ai/stream',
      headers: { authorization: `Bearer ${token()}`, 'idempotency-key': 'k1' },
      payload,
    });
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe('GATEWAY_UNAVAILABLE');
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it.each([
    ['a missing idempotency key', { key: null }, 400],
    ['a generate-only profile', { body: { ...payload, operation: 'chat_text' } }, 403],
    ['a model outside the allowlist', { body: { ...payload, model: 'other' } }, 403],
    ['an unknown field', { body: { ...payload, stream: true } }, 400],
  ])('rejects %s before any admission', async (_name, options, status) => {
    const { response } = await collect(options);
    expect(response.statusCode).toBe(status);
    expect(prepareStream).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(streamGenerateContent).not.toHaveBeenCalled();
  });

  it('answers 503 and never calls the provider when preparation or limits are unusable', async () => {
    prepareStream.mockResolvedValueOnce(null);
    expect((await collect()).response.statusCode).toBe(503);
    limits.maxEvents = 0;
    expect((await collect()).response.statusCode).toBe(503);
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(streamGenerateContent).not.toHaveBeenCalled();
  });
});

describe('POST /v1/ai/stream events', () => {
  it('streams ordered events with final observed usage and no provider details', async () => {
    provider(endedBody(
      line('Hel'),
      line('lo'),
      line('!', {
        finishReason: 'STOP',
        usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 3, totalTokenCount: 7 },
      }),
    ));

    const { response, text } = await collect();
    const events = parseEvents(text);

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('text/event-stream');
    expect(events.map(e => e.type)).toEqual(['started', 'delta', 'delta', 'delta', 'completed']);
    expect(events.map(e => e.id)).toEqual([1, 2, 3, 4, 5]);
    expect(events.every(e => e.data.request_id === requestId && e.data.event_id === e.id)).toBe(true);
    expect(events.filter(e => e.type === 'delta').map(e => e.data.text).join('')).toBe('Hello!');
    expect(events.at(-1).data).toMatchObject({
      state: 'SUCCEEDED',
      usage: { source: 'observed', inputTokens: 4, outputTokens: 3, totalTokens: 7 },
    });
    for (const hidden of [credentialId, secret, 'googleapis', 'x-goog-api-key']) expect(text).not.toContain(hidden);
    expect(mocks.execute.mock.calls[0][0].request).toMatchObject({
      operation, idempotencyKey: 'stream-1', product: 'web',
    });
  });

  it('recovers a confirmed empty stream before headers and emits only the alternate reply', async () => {
    const defaultPrepare = prepareStream.getMockImplementation();
    const retry = vi.fn(async () => ({
      credentialId,
      createDispatch: createGeminiStreamDispatch({
        providerModel: 'gemini-2.5-flash-lite', text: 'Fixture prompt', maxOutputTokens: 64,
        maxUpstreamBytes: 8 * 1024 * 1024, maxLineBytes: 128 * 1024,
      }),
    }));
    prepareStream.mockImplementationOnce(async () => ({ ...await defaultPrepare(), retry }));
    vi.mocked(streamGenerateContent)
      .mockResolvedValueOnce({ status: 200, bodyStream: endedBody(line('', { finishReason: 'STOP' })) })
      .mockResolvedValueOnce({ status: 200, bodyStream: endedBody(line('recovered', { finishReason: 'MAX_TOKENS' })) });
    mocks.execute.mockImplementationOnce(async ({ dispatch, retry, signal }) => {
      const result = await dispatch({ requestId, credentialId, signal });
      expect(result).toMatchObject({ status: 'FAILED', retryable: true, retryReason: 'empty_text' });
      const replacement = await retry({ credentialId, retryReason: result.retryReason });
      return fakeExecute({ dispatch: replacement.dispatch, signal });
    });

    const { response, text } = await collect();
    const frames = parseEvents(text);
    expect(response.statusCode).toBe(200);
    expect(retry).toHaveBeenCalledOnce();
    expect(frames.map(frame => frame.type)).toEqual(['started', 'delta', 'completed']);
    expect(frames[0].data).toMatchObject({ model_used: 'gemini-2.5-flash-lite', provider_model: 'gemini-2.5-flash-lite', model_alias: payload.model });
    expect(frames[2].data).toMatchObject({ model_used: payload.model, provider_model: 'gemini-2.5-flash-lite', model_alias: payload.model });
    expect(frames[1].data.text).toBe('recovered');
    expect(frames[2].data.truncated).toBe(true);
  });

  it('reports usage as null, not zero, when the provider sent none', async () => {
    provider(endedBody(line('x', { finishReason: 'STOP' })));
    const events = parseEvents((await collect()).text);
    expect(events.at(-1).data.usage).toBeNull();
  });

  it('returns recovery status JSON for a known request and does not stream again', async () => {
    mocks.execute.mockResolvedValueOnce({ status: 'replayed', requestId, state: 'SUCCEEDED' });
    mocks.execute.mockResolvedValueOnce({ status: 'replayed', requestId, state: 'DISPATCHING' });
    mocks.execute.mockResolvedValueOnce({ status: 'replayed', requestId, state: 'UNRESOLVED' });

    const done = await collect();
    const pending = await collect();
    const unknown = await collect();

    expect(done.response.headers['content-type']).toContain('application/json');
    expect([done.response.statusCode, pending.response.statusCode, unknown.response.statusCode]).toEqual([200, 202, 409]);
    expect(JSON.parse(done.text)).toEqual({ request_id: requestId, state: 'SUCCEEDED' });
    expect(JSON.parse(unknown.text).code).toBe('OUTCOME_UNKNOWN');
    expect(streamGenerateContent).not.toHaveBeenCalled();
  });

  it('answers a provider rejection before headers with a JSON error', async () => {
    provider(new PassThrough(), 429);
    const { response, text } = await collect();
    expect(response.statusCode).toBe(502);
    expect(JSON.parse(text)).toMatchObject({ code: 'PROVIDER_FAILED', request_id: requestId });
  });

  it('ends with an OUTCOME_UNKNOWN event when the provider stream breaks after start', async () => {
    const body = new PassThrough();
    body.write(line('partial'));
    provider(body);
    setTimeout(() => body.destroy(new Error(`broken ${secret}`)), 50);

    const { text } = await collect();
    const events = parseEvents(text);

    expect(events.map(e => e.type)).toEqual(['started', 'delta', 'error']);
    expect(events.at(-1).data).toMatchObject({ code: 'OUTCOME_UNKNOWN', state: 'UNRESOLVED', request_id: requestId });
    expect(text).not.toContain(secret);
  });

  it('stops the upstream and sends a safe error when the event cap is exceeded', async () => {
    limits.maxEvents = 4;
    const body = new PassThrough();
    for (let i = 0; i < 6; i++) body.write(line(`t${i}`));
    provider(body);

    const events = parseEvents((await collect()).text);

    expect(events.map(e => e.type)).toEqual(['started', 'delta', 'delta', 'error']);
    expect(events.map(e => e.id)).toEqual([1, 2, 3, 4]);
    expect(events.at(-1).data).toMatchObject({ code: 'PROVIDER_FAILED', state: 'FAILED' });
    await vi.waitFor(() => expect(body.destroyed).toBe(true));
  });

  it('enforces the byte caps for one event and for the whole stream', async () => {
    limits.maxEventBytes = 512;
    const big = new PassThrough();
    big.write(line('x'.repeat(1000)));
    provider(big);
    const single = parseEvents((await collect()).text);
    expect(single.map(e => e.type)).toEqual(['started', 'error']);

    limits.maxEventBytes = 4096;
    limits.maxStreamBytes = 1000;
    const many = new PassThrough();
    for (let i = 0; i < 10; i++) many.write(line('y'.repeat(200)));
    provider(many);
    const total = parseEvents((await collect()).text);
    expect(total.at(-1).type).toBe('error');
    expect(total.filter(e => e.type === 'delta').length).toBeLessThan(5);
    await vi.waitFor(() => expect(many.destroyed).toBe(true));
  });
});

describe('POST /v1/ai/stream cancellation', () => {
  it('aborts the provider request when the client leaves before provider headers', async () => {
    let entered;
    let aborted;
    const upstreamStarted = new Promise(resolve => { entered = resolve; });
    const upstreamAborted = new Promise(resolve => { aborted = resolve; });
    vi.mocked(streamGenerateContent).mockImplementationOnce((_k, _m, _p, _o, _t, { signal }) =>
      new Promise((_, reject) => {
        signal.addEventListener('abort', () => { aborted(signal.reason); reject(signal.reason); }, { once: true });
        entered();
      }));

    const { client, responded } = connect();
    const gotResponse = vi.fn();
    responded.then(gotResponse, () => {});
    await upstreamStarted;
    expect(gotResponse).not.toHaveBeenCalled();
    const left = performance.now();
    client.destroy();

    await upstreamAborted;
    expect(performance.now() - left).toBeLessThan(1000);
    expect(streamGenerateContent).toHaveBeenCalledOnce();
  });

  it('destroys an idle upstream body when the client leaves after headers', async () => {
    const body = new PassThrough();
    provider(body);
    const { responded } = connect();
    // Headers are sent only after the first event, so feed one delta.
    body.write(line('first'));
    const response = await responded;
    expect(response.statusCode).toBe(200);
    expect(body.destroyed).toBe(false);

    response.destroy();

    await vi.waitFor(() => expect(body.destroyed).toBe(true), { timeout: 2000 });
  });

  it('stops reading the provider for a client that never reads', async () => {
    limits = {
      ...baseLimits, maxEvents: 100_000, maxEventBytes: 256 * 1024, maxStreamBytes: 512 * 1024 * 1024, drainTimeoutMs: 200,
    };
    const body = new PassThrough();
    provider(body);
    const chunk = line('z'.repeat(60 * 1024));
    let written = 0;
    const pump = setInterval(() => {
      for (let i = 0; i < 20 && !body.destroyed; i++) {
        body.write(chunk);
        written++;
      }
    }, 1);

    const { responded } = connect();
    const response = await responded;
    response.pause();

    try {
      await vi.waitFor(() => expect(body.destroyed).toBe(true), { timeout: 8000, interval: 50 });
    } finally {
      clearInterval(pump);
    }
    expect(written).toBeGreaterThan(0);
    expect(response.destroyed || response.complete || response.readableLength >= 0).toBe(true);
  });
});
