import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const stores = vi.hoisted(() => ({ getCredential: vi.fn(), stream: vi.fn() }));

vi.mock('../../src/db/credentials.js', () => ({ getActiveCredentialMaterial: stores.getCredential }));
vi.mock('../../src/services/gemini.js', () => ({ streamGenerateContent: stores.stream }));

import { createGeminiStreamDispatch } from '../../src/gateway/geminiStreamAdapter.js';

const credentialId = 'eb97d533-4b5d-4111-aa80-e4b72c99360c';
const requestId = '7eb7fae2-ad22-4106-831a-8a4945814aa2';
const secret = 'fixture-encrypted-credential-material';
const settings = {
  providerModel: 'gemini-2.5-flash', text: 'Prompt', maxOutputTokens: 40, maxUpstreamBytes: 4096, maxLineBytes: 1024,
};

const line = (parts, extra = {}) => `data: ${JSON.stringify({
  candidates: [{ content: { parts: parts.map(text => (typeof text === 'string' ? { text } : text)) }, ...extra }],
  ...(extra.usageMetadata && { usageMetadata: extra.usageMetadata }),
})}\n\n`;

function makeSink() {
  const events = [];
  return {
    events,
    start: vi.fn(async (id, model) => { events.push(['start', id, model]); }),
    delta: vi.fn(async text => { events.push(['delta', text]); }),
  };
}

function run(sink, signal = new AbortController().signal) {
  return createGeminiStreamDispatch(settings)(sink)({ requestId, credentialId, signal });
}

function upstreamWith(...chunks) {
  const body = new PassThrough();
  for (const chunk of chunks) body.write(chunk);
  body.end();
  return body;
}

beforeEach(() => {
  vi.resetAllMocks();
  stores.getCredential.mockResolvedValue(secret);
});

describe('createGeminiStreamDispatch()', () => {
  it.each([[503, 'OTHER'], [401, 'KEY_INVALID'], [404, 'OTHER']])(
    'can retry %i without reading a stalled body', async (status, providerErrorClass) => {
      const body = new PassThrough();
      const read = vi.spyOn(body, Symbol.asyncIterator);
      stores.stream.mockResolvedValue({ status, bodyStream: body });
      const sink = makeSink();
      expect(await run(sink)).toEqual({
        status: 'FAILED', usage: null, retryable: true, providerStatus: status, providerErrorClass,
      });
      expect(read).not.toHaveBeenCalled();
      expect(body.destroyed).toBe(true);
      expect(sink.events).toEqual([]);
    },
  );

  it('keeps daily quota classification from a 429 body', async () => {
    const bodyStream = upstreamWith(JSON.stringify({ error: { message: 'per day' } }));
    stores.stream.mockResolvedValue({ status: 429, bodyStream });
    expect(await run(makeSink())).toMatchObject({ providerRateScope: 'day', retryable: true });
  });

  it('times only the first visible output and excludes content', async () => {
    const log = { info: vi.fn() };
    const bodyStream = upstreamWith(line([{ thought: true, text: secret }, '']),
      line([{ functionCall: { name: 'lookup', args: { query: 'private' } } }, 'second'], { finishReason: 'STOP' }));
    stores.stream.mockResolvedValue({ status: 200, bodyStream });
    const sink = { ...makeSink(), toolCall: vi.fn() };
    const request = { functionDeclarations: [{ name: 'lookup', parameters: { type: 'object' } }] };
    const result = createGeminiStreamDispatch({ ...settings, request, log })(sink)({
      requestId, credentialId, signal: new AbortController().signal,
    });
    expect((await result).status).toBe('SUCCEEDED');
    expect(log.info.mock.calls).toEqual([['[gateway] stream timing', {
      requestId, model: settings.providerModel, kind: 'tool_call', headersMs: expect.any(Number), firstOutputMs: expect.any(Number),
    }]]);
  });

  it('validates server settings', () => {
    expect(() => createGeminiStreamDispatch({ ...settings, maxUpstreamBytes: 0 })).toThrow(TypeError);
    expect(() => createGeminiStreamDispatch({ ...settings, providerModel: 'bad/model' })).toThrow(TypeError);
  });

  it('forwards visible text across split chunks and returns observed usage only', async () => {
    const whole = line(['Hel'])
      + line(['lo', { text: secret, thought: true }])
      + line(['!'], { finishReason: 'STOP', usageMetadata: { promptTokenCount: 3, totalTokenCount: 9, bad: 1 } });
    const body = upstreamWith(whole.slice(0, 30), whole.slice(30));
    stores.stream.mockResolvedValue({ status: 200, bodyStream: body });
    const sink = makeSink();

    const outcome = await run(sink);

    expect(outcome).toEqual({
      status: 'SUCCEEDED', value: null, usage: { source: 'observed', inputTokens: 3, totalTokens: 9 },
    });
    expect(sink.events).toEqual([['start', requestId, 'gemini-2.5-flash'], ['delta', 'Hel'], ['delta', 'lo'], ['delta', '!']]);
    expect(stores.stream).toHaveBeenCalledWith(
      secret, 'gemini-2.5-flash', 'Prompt', { maxOutputTokens: 40 }, undefined, { signal: expect.any(AbortSignal) },
    );
    expect(body.destroyed).toBe(true);
  });

  it('passes the policy deadline to the provider transport while preserving its original signal', async () => {
    stores.stream.mockResolvedValue({status:200,bodyStream:upstreamWith(line(['Done'],{finishReason:'STOP'}))});
    const signal=new AbortController().signal;
    const outcome=await createGeminiStreamDispatch({...settings,maxProviderMs:600_000})(makeSink())({requestId,credentialId,signal});
    expect(outcome.status).toBe('SUCCEEDED');
    expect(stores.stream.mock.calls[0][5]).toMatchObject({signal,providerDeadlineMs:600_000});
    expect(stores.stream).toHaveBeenCalledOnce();
  });

  it.each([[[]], [['   ']], [[{ text: 'thought only', thought: true }]]])('does not complete an empty visible answer (%j)', async parts => {
    stores.stream.mockResolvedValue({ status: 200, bodyStream: upstreamWith(line(parts, {
      finishReason: 'STOP', usageMetadata: { totalTokenCount: 5 },
    })) });
    const sink = makeSink();
    expect(await run(sink)).toEqual({ status: 'FAILED', usage: { source: 'observed', totalTokens: 5 },
      retryable: true, retryReason: 'empty_text' });
    expect(sink.start).not.toHaveBeenCalled();
    expect(sink.delta).not.toHaveBeenCalled();
  });

  it('never replays a confirmed empty tool declaration turn as plain-text recovery', async () => {
    stores.stream.mockResolvedValue({ status:200, bodyStream:upstreamWith(line([], { finishReason:'STOP' })) });
    const sink = makeSink();
    const dispatch = createGeminiStreamDispatch({ ...settings, request:{ functionDeclarations:[
      { name:'run_app_tool', description:'fixture', parameters:{type:'object'} } ] } })(sink);
    expect(await dispatch({requestId,credentialId,signal:new AbortController().signal})).toEqual({status:'FAILED',usage:null});
    expect(sink.start).not.toHaveBeenCalled();
  });

  it.each([
    [['{"first":', 'true}'], 'STOP', false, 'valid'],
    [['{bad}'], 'STOP', false, 'invalid'],
    [['[]'], 'STOP', true, 'invalid'],
    [['{"unfinished":'], 'MAX_TOKENS', true, 'unverified'],
  ])('keeps structured shadow verdicts separate from the stream outcome', async (parts, reason, objectOnly, verdict) => {
    const observeStructuredOutput = vi.fn();
    stores.stream.mockResolvedValue({ status: 200, bodyStream: upstreamWith(...parts.map((part, i) =>
      line([part], i === parts.length - 1 ? { finishReason: reason } : {}))) });
    const sink = makeSink();
    await expect(createGeminiStreamDispatch({ ...settings, request: { responseFormat: 'json' } })(sink)({
      requestId, credentialId, signal: new AbortController().signal, observeStructuredOutput, shadowJsonObject: objectOnly,
    })).resolves.toMatchObject({ status: 'SUCCEEDED' });
    expect(sink.delta.mock.calls.flat()).toEqual(parts);
    expect(observeStructuredOutput).toHaveBeenCalledExactlyOnceWith(verdict);
  });

  it('has no structured verdict for an unresolved stream or an ordinary free-text request', async () => {
    const observer = vi.fn();
    const ctx = { requestId, credentialId, signal: new AbortController().signal, observeStructuredOutput: observer };
    stores.stream.mockResolvedValueOnce({ status: 200, bodyStream: upstreamWith(line(['partial'])) });
    await expect(createGeminiStreamDispatch({ ...settings, request: { responseFormat: 'json' } })(makeSink())(ctx))
      .rejects.toThrow('did not confirm');
    stores.stream.mockResolvedValueOnce({ status: 200, bodyStream: upstreamWith(line(['text'], { finishReason: 'STOP' })) });
    await expect(createGeminiStreamDispatch(settings)(makeSink())(ctx)).resolves.toMatchObject({ status: 'SUCCEEDED' });
    expect(observer).not.toHaveBeenCalled();
  });

  it('accepts multiline provider events and fragmented CRLF boundaries', async () => {
    const chunks = [
      'event: message\r\ndata: {"candidates": [\r',
      '\ndata: {"content":{"parts":[{"text":"hello"}]},"finishReason":"STOP"}],\r\n',
      'data: "usageMetadata":{"totalTokenCount":9}}\r\n\r',
      '\ndata: [DONE]\n\n',
    ];
    stores.stream.mockResolvedValue({ status: 200, bodyStream: upstreamWith(...chunks) });
    const sink = makeSink();
    expect(await run(sink)).toMatchObject({ status: 'SUCCEEDED', usage: { totalTokens: 9, source: 'observed' } });
    expect(sink.delta.mock.calls).toEqual([['hello']]);
  });

  it('observes the first visible text once without passing any content to shadow telemetry', async () => {
    const observeFirstText = vi.fn();
    stores.stream.mockResolvedValue({ status: 200, bodyStream: upstreamWith(
      line([{ text: 'thought', thought: true }]), line(['   ']), line(['first']), line(['last'], { finishReason: 'STOP' }),
    ) });
    await expect(createGeminiStreamDispatch(settings)(makeSink())({
      requestId, credentialId, signal: new AbortController().signal, observeFirstText,
    })).resolves.toMatchObject({ status: 'SUCCEEDED' });
    expect(observeFirstText).toHaveBeenCalledExactlyOnceWith(expect.any(Number));
    expect(observeFirstText.mock.calls[0][0]).toBeGreaterThanOrEqual(0);
  });

  it('holds leading indentation until the first real text', async () => {
    stores.stream.mockResolvedValue({ status: 200, bodyStream: upstreamWith(line(['  ']), line(['word'], { finishReason: 'STOP' })) });
    const sink = makeSink();
    expect(await run(sink)).toMatchObject({ status: 'SUCCEEDED' });
    expect(sink.events).toEqual([['start', requestId, settings.providerModel], ['delta', '  '], ['delta', 'word']]);
  });

  it('records an explicit provider prompt block without starting or replaying the stream', async () => {
    stores.stream.mockResolvedValue({ status: 200, bodyStream: upstreamWith(
      'data: {"promptFeedback":{"blockReason":"SAFETY"},"usageMetadata":{"promptTokenCount":7}}\n\n') });
    const sink = makeSink();
    expect(await run(sink)).toEqual({ status: 'FAILED', usage: { source: 'observed', inputTokens: 7 } });
    expect(sink.start).not.toHaveBeenCalled();
  });

  it('merges sparse cumulative snapshots without summing repeated counters', async () => {
    stores.stream.mockResolvedValue({ status: 200, bodyStream: upstreamWith(
      line(['one'], { usageMetadata: { promptTokenCount: 6, candidatesTokenCount: 1 } }),
      line(['two'], { finishReason: 'STOP', usageMetadata: { candidatesTokenCount: 2, totalTokenCount: 8 } }),
    ) });
    expect((await run(makeSink())).usage).toEqual({ source: 'observed', inputTokens: 6, outputTokens: 2, totalTokens: 8 });
  });

  it('publishes observed counters before an incomplete stream falls into the unresolved outcome', async () => {
    const observeUsage = vi.fn();
    stores.stream.mockResolvedValue({ status: 200, bodyStream: upstreamWith(
      line(['partial'], { usageMetadata: { promptTokenCount: 6 } })) });
    await expect(createGeminiStreamDispatch(settings)(makeSink())({
      requestId, credentialId, signal: new AbortController().signal, observeUsage,
    })).rejects.toThrow('did not confirm');
    expect(observeUsage).toHaveBeenCalledExactlyOnceWith({ inputTokens: 6, source: 'observed' });
  });

  it('keeps the provider token ceiling on a partial but usable answer', async () => {
    stores.stream.mockResolvedValue({ status: 200, bodyStream: upstreamWith(line(['partial'], { finishReason: 'MAX_TOKENS' })) });
    expect(await run(makeSink())).toMatchObject({ status: 'SUCCEEDED', finishReason: 'MAX_TOKENS' });
  });

  it('reports no usage rather than inventing zeros', async () => {
    stores.stream.mockResolvedValue({ status: 200, bodyStream: upstreamWith(line(['x'], { finishReason: 'STOP' })) });
    expect((await run(makeSink())).usage).toBeNull();
  });

  it('fails without starting the stream when the provider rejects, and drops its body', async () => {
    const body = new PassThrough();
    stores.stream.mockResolvedValue({ status: 429, bodyStream: body });
    const sink = makeSink();

    expect(await run(sink)).toEqual({
      status: 'FAILED', usage: null, retryable: true, providerStatus: 429, providerErrorClass: 'RATE_LIMITED',
      providerRateScope: 'minute',
    });
    expect(sink.start).not.toHaveBeenCalled();
    expect(body.destroyed).toBe(true);
  });

  it('is a known failure when a stream limit stops the upstream', async () => {
    const body = upstreamWith(line(['a'], { usageMetadata: { totalTokenCount: 5 } }), line(['b']));
    stores.stream.mockResolvedValue({ status: 200, bodyStream: body });
    const sink = makeSink();
    sink.delta.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'STREAM_LIMIT' }));

    expect(await run(sink)).toEqual({ status: 'FAILED', usage: { source: 'observed', totalTokens: 5 } });
    expect(body.destroyed).toBe(true);
  });

  it.each(['a'.repeat(1050), 'é'.repeat(600)])('checks every complete line in UTF-8 bytes', async text => {
    const body = upstreamWith(line([text], { finishReason: 'STOP' }));
    stores.stream.mockResolvedValue({ status: 200, bodyStream: body });
    const sink = makeSink();
    expect(await run(sink)).toEqual({ status: 'FAILED', usage: null });
    expect(sink.delta).not.toHaveBeenCalled();
  });

  it('bounds upstream bytes and line length', async () => {
    stores.stream.mockResolvedValueOnce({ status: 200, bodyStream: upstreamWith('x'.repeat(2000)) });
    expect(await run(makeSink())).toEqual({ status: 'FAILED', usage: null });

    const many = line(['a']).repeat(100);
    stores.stream.mockResolvedValueOnce({ status: 200, bodyStream: upstreamWith(many) });
    expect(await run(makeSink())).toEqual({ status: 'FAILED', usage: null });
  });

  it.each([
    ['ends without a finish reason', [line(['partial'])]],
    ['contains invalid JSON', ['data: {not json}\n\n']],
    ['echoes the credential', [line([secret], { finishReason: 'STOP' })]],
  ])('does not confirm an outcome when the stream %s', async (_name, chunks) => {
    const body = upstreamWith(...chunks);
    stores.stream.mockResolvedValue({ status: 200, bodyStream: body });

    await expect(run(makeSink())).rejects.toThrow('Gemini stream dispatch did not confirm an outcome');
    expect(body.destroyed).toBe(true);
  });

  it('finishes after bounded trailing usage even if the provider leaves the stream open', async () => {
    const body = new PassThrough();
    body.write(line(['complete answer'], { finishReason: 'STOP' }));
    body.write('data: {"usageMetadata":{"totalTokenCount":7}}\n\n');
    stores.stream.mockResolvedValue({ status: 200, bodyStream: body });
    const sink = makeSink();
    try {
      expect(await run(sink)).toEqual({ status: 'SUCCEEDED', value: null, usage: { source: 'observed', totalTokens: 7 } });
      expect(sink.delta.mock.calls).toEqual([['complete answer']]);
      expect(body.destroyed).toBe(true);
    } finally {
      body.destroy();
    }
  });

  it('finishes immediately at an explicit done marker after STOP and records trailing usage', async () => {
    const body = new PassThrough();
    body.write(line(['complete'], { finishReason: 'STOP' }));
    body.write('data: {"usageMetadata":{"totalTokenCount":7}}\n\ndata: [DONE]\n\n');
    stores.stream.mockResolvedValue({ status: 200, bodyStream: body });
    const sink = makeSink();
    try {
      const destroyed = vi.spyOn(body, 'destroy');
      expect(await run(sink)).toEqual({ status: 'SUCCEEDED', value: null, usage: { source: 'observed', totalTokens: 7 } });
      // The old path destroyed the held-open stream when the 250 ms grace timer fired.
      expect(destroyed.mock.calls.some(([reason]) => reason?.message === 'Trailing provider usage deadline')).toBe(false);
      expect(body.destroyed).toBe(true);
    } finally { body.destroy(); }
  });

  it('never treats a bare done marker as a semantic finish', async () => {
    stores.stream.mockResolvedValue({ status: 200, bodyStream: upstreamWith(line(['partial']), 'data: [DONE]\n\n') });
    await expect(run(makeSink())).rejects.toThrow('did not confirm');
  });

  it('still sees an error received in the same chunk after a done marker', async () => {
    stores.stream.mockResolvedValue({ status: 200, bodyStream: upstreamWith(
      line(['complete'], { finishReason: 'STOP' }) + 'data: [DONE]\n\ndata: {"error":{"code":503}}\n\n',
    ) });
    expect(await run(makeSink())).toMatchObject({ status: 'FAILED' });
  });

  it('does not complete after a late provider error even if STOP was seen', async () => {
    const body = upstreamWith(
      line(['partial'], { finishReason: 'STOP', usageMetadata: { promptTokenCount: 5 } }),
      'data: {"error":{"status":"INTERNAL","message":"private fixture detail"}}\n\n',
      line(['stale delta']),
    );
    stores.stream.mockResolvedValue({ status: 200, bodyStream: body });
    const sink = makeSink();
    expect(await run(sink)).toEqual({ status: 'FAILED', usage: { source: 'observed', inputTokens: 5 } });
    expect(sink.delta.mock.calls).toEqual([['partial']]);
    expect(body.destroyed).toBe(true);
  });

  it('waits for a real terminal reason after a provider placeholder', async () => {
    const body = upstreamWith(line(['Part one'], { finishReason: 'FINISH_REASON_UNSPECIFIED' }),
      line([' part two'], { finishReason: 'STOP' }));
    stores.stream.mockResolvedValue({ status: 200, bodyStream: body });
    const sink = makeSink();
    expect(await run(sink)).toMatchObject({ status: 'SUCCEEDED' });
    expect(sink.delta.mock.calls).toEqual([['Part one'], [' part two']]);
  });

  it('treats a provider refusal as a known failure', async () => {
    const body = upstreamWith(line(['fixture text'], { finishReason: 'SAFETY' }));
    stores.stream.mockResolvedValue({ status: 200, bodyStream: body });
    const sink = makeSink();
    expect(await run(sink)).toEqual({ status: 'FAILED', usage: null });
    expect(sink.start).not.toHaveBeenCalled();
    expect(sink.delta).not.toHaveBeenCalled();
  });

  it('destroys the upstream body when the client sink fails', async () => {
    const body = new PassThrough();
    body.write(line(['a']));
    stores.stream.mockResolvedValue({ status: 200, bodyStream: body });
    const sink = makeSink();
    sink.delta.mockRejectedValue(new Error('Client disconnected'));

    await expect(run(sink)).rejects.toThrow('did not confirm');
    expect(body.destroyed).toBe(true);
  });

  it('passes the abort signal to the provider and hides abort details', async () => {
    const controller = new AbortController();
    stores.stream.mockImplementation((_k, _m, _p, _o, _t, { signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    const pending = run(makeSink(), controller.signal);
    await vi.waitFor(() => expect(stores.stream).toHaveBeenCalled());
    controller.abort(new Error(`private ${secret}`));

    const error = await pending.catch(e => e);
    expect(error.message).toBe('Gemini stream dispatch did not confirm an outcome');
    expect(error.message).not.toContain(secret);
  });

  it('fails when the credential is gone and before any provider call when the context is invalid', async () => {
    stores.getCredential.mockResolvedValue(null);
    expect(await run(makeSink())).toEqual({ status: 'FAILED', usage: null, retryable: true });
    expect(stores.stream).not.toHaveBeenCalled();
    await expect(createGeminiStreamDispatch(settings)(makeSink())({ credentialId: 'bad', signal: AbortSignal.abort() }))
      .rejects.toThrow('did not confirm');
  });

  it('logs one safe reason line, with the request ID, for every known failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      stores.getCredential.mockResolvedValueOnce(null);
      await run(makeSink());
      stores.stream.mockResolvedValueOnce({ status: 403, bodyStream: new PassThrough() });
      await run(makeSink());
      stores.stream.mockResolvedValueOnce({ status: 200, bodyStream: upstreamWith(line(['a'])) });
      const sink = makeSink();
      sink.delta.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'STREAM_DRAIN_TIMEOUT' }));
      await run(sink);

      const context = { requestId, model: 'gemini-2.5-flash' };
      expect(warn.mock.calls).toEqual([
        ['[gateway] stream failed: credential_not_active', context],
        ['[gateway] stream failed: provider_status:403', context],
        ['[gateway] stream failed: stream_drain_timeout', context],
      ]);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
    } finally {
      warn.mockRestore();
    }
  });

  it('marks a provider 400 as a confirmed failure eligible for another model', async () => {
    stores.stream.mockResolvedValueOnce({ status: 400, bodyStream: new PassThrough() });
    await expect(run(makeSink())).resolves.toEqual({
      status: 'FAILED', usage: null, retryable: true, providerStatus: 400, providerErrorClass: 'OTHER',
    });
  });

  it('labels a leaked key from a bounded error body without returning the body', async () => {
    const message = 'Your API key was reported as leaked.';
    const body = upstreamWith(JSON.stringify({ error: { message } }));
    stores.stream.mockResolvedValueOnce({ status: 403, bodyStream: body });
    const outcome = await run(makeSink());
    expect(outcome).toMatchObject({ status: 'FAILED', providerStatus: 403, providerErrorClass: 'KEY_LEAKED' });
    expect(JSON.stringify(outcome)).not.toContain(message);
  });

  it('retries a failure before the request is sent, and a connect error, but not a later one', async () => {
    stores.getCredential.mockRejectedValueOnce(new Error(secret));
    await expect(run(makeSink())).resolves.toEqual({ status: 'FAILED', usage: null, retryable: true });
    stores.stream.mockRejectedValueOnce(Object.assign(new Error(secret), { code: 'ECONNREFUSED' }));
    await expect(run(makeSink())).resolves.toEqual({ status: 'FAILED', usage: null, retryable: true });
    // A reset after the response started is ambiguous.
    stores.stream.mockResolvedValueOnce({ status: 200, bodyStream: upstreamWith(line(['a'])) });
    const sink = makeSink();
    sink.delta.mockRejectedValueOnce(Object.assign(new Error(secret), { code: 'ECONNRESET' }));
    await expect(run(sink)).rejects.toThrow('did not confirm');
  });
});

it.each([
  [503, false, true, true],
  [503, true, true, false],
  [400, false, false, false],
])('handles Flow stream error %i after visible text %s', async (code, visible, cool, retry) => {
  const onStreamFailure = vi.fn();
  const log = { warn: vi.fn() };
  const sink = makeSink();
  const bodyStream = upstreamWith(visible ? line(['partial']) : '', 'data: ' + JSON.stringify({ error: { code, message: secret } }) + '\n\n');
  stores.stream.mockResolvedValue({ status: 200, bodyStream });
  const outcome = await createGeminiStreamDispatch({ ...settings, onStreamFailure, log })(sink)({
    requestId, credentialId, signal: new AbortController().signal,
  });
  expect(outcome).toMatchObject({ status: 'FAILED', providerStatus: code });
  expect(Boolean(outcome.retryable)).toBe(retry);
  expect(onStreamFailure).toHaveBeenCalledTimes(Number(cool));
  expect(JSON.stringify(log.warn.mock.calls)).not.toContain(secret);
});

it.each([ [9000,true], [1000,false] ])('observes first visible provider output at %dms without cancelling', async (elapsed, expected) => {
  let clock=0, dispatched, release;
  const timing=vi.spyOn(performance,'now').mockImplementation(()=>clock);
  const ready=new Promise(resolve=>{dispatched=resolve;});
  const onSlowFirstOutput=vi.fn();
  stores.stream.mockImplementation(()=>new Promise(resolve=>{release=resolve;dispatched();}));
  const sink=makeSink();
  try {
    const result=createGeminiStreamDispatch({...settings,onSlowFirstOutput})(sink)({requestId,credentialId,signal:new AbortController().signal});
    await ready; clock=elapsed;
    release({status:200,bodyStream:upstreamWith(line(['answer'],{finishReason:'STOP'}))});
    expect((await result).status).toBe('SUCCEEDED');
    expect(onSlowFirstOutput).toHaveBeenCalledTimes(Number(expected));
    expect(sink.start).toHaveBeenCalledOnce();
  } finally {timing.mockRestore();}
});
describe('Flow transport timeout health evidence', () => {
  it.each([
    ['wrapped headers timeout', 'TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', true],
    ['direct headers timeout', 'UND_ERR_HEADERS_TIMEOUT', undefined, true],
    ['wrapped body timeout', 'TIMEOUT', 'UND_ERR_BODY_TIMEOUT', true],
    ['connection timeout', 'TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT', false],
    ['unknown timeout', 'TIMEOUT', undefined, false],
    ['ambiguous reset', 'ECONNRESET', undefined, false],
  ])('marks only known provider no-output transport timeouts (%s)', async (_label, code, originalCode, marked) => {
    const onStreamFailure=vi.fn(), sink=makeSink(), log={warn:vi.fn()};
    stores.stream.mockRejectedValue(Object.assign(new Error(secret),{code,originalCode}));
    const result=createGeminiStreamDispatch({...settings,onStreamFailure,log})(sink)({requestId,credentialId,signal:new AbortController().signal});
    if(originalCode==='UND_ERR_CONNECT_TIMEOUT')
      await expect(result).resolves.toEqual({status:'FAILED',usage:null,retryable:true});
    else await expect(result).rejects.toThrow('did not confirm an outcome');
    expect(onStreamFailure).toHaveBeenCalledTimes(Number(marked));
    if(marked)expect(onStreamFailure).toHaveBeenCalledWith(undefined);
    expect(sink.start).not.toHaveBeenCalled();
    expect(stores.stream).toHaveBeenCalledOnce();
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain(secret);
  });
  it.each(['AbortError','TimeoutError'])('does not mark a local signal %s', async name => {
    const controller=new AbortController(),onStreamFailure=vi.fn();
    stores.stream.mockImplementation(async()=>{
      controller.abort(new DOMException('client/local bound',name));
      throw Object.assign(new Error(secret),{code:'TIMEOUT',originalCode:'UND_ERR_HEADERS_TIMEOUT'});
    });
    await expect(createGeminiStreamDispatch({...settings,onStreamFailure})(makeSink())({requestId,credentialId,signal:controller.signal})).rejects.toThrow('did not confirm');
    expect(onStreamFailure).not.toHaveBeenCalled();
  });
  it.each([false,true])('marks a body transport timeout only before visible output (visible=%s)', async visible => {
    const onStreamFailure=vi.fn(),sink=makeSink();
    const bodyStream=new PassThrough();
    const failure=Object.assign(new Error(secret),{code:'UND_ERR_BODY_TIMEOUT'});
    stores.stream.mockResolvedValue({status:200,bodyStream});
    if(visible){
      bodyStream.write(line(['partial']));
      sink.delta.mockImplementation(async()=>{setImmediate(()=>bodyStream.destroy(failure));});
    }else setImmediate(()=>bodyStream.destroy(failure));
    await expect(createGeminiStreamDispatch({...settings,onStreamFailure})(sink)({requestId,credentialId,signal:new AbortController().signal})).rejects.toThrow('did not confirm');
    expect(onStreamFailure).toHaveBeenCalledTimes(visible?0:1);
    expect(sink.start).toHaveBeenCalledTimes(visible?1:0);
    expect(stores.stream).toHaveBeenCalledOnce();
  });
});


it('timeout evidence reorders only future requests with the same weak shape for five minutes', async () => {
  const { markStreamFailure, markModelFailed, orderModels, resetProviderHealth }=await import('../../src/gateway/providerHealth.js');
  const scope='flow/flow_chat/stream/true/false/true/false/false/false';
  const models=['gemini-2.5-flash','gemini-2.5-pro'],now=1000;
  resetProviderHealth();
  try{
    stores.stream.mockRejectedValue(Object.assign(new Error(secret),{code:'TIMEOUT',originalCode:'UND_ERR_HEADERS_TIMEOUT'}));
    const onStreamFailure=vi.fn(status=>{
      // This is the production flow_chat wiring callback.
      markStreamFailure(models[0],scope,now);
      if([500,502,503,504].includes(status))markModelFailed(models[0],now);
    });
    await expect(createGeminiStreamDispatch({...settings,onStreamFailure})(makeSink())({requestId,credentialId,signal:new AbortController().signal})).rejects.toThrow('did not confirm');
    expect(orderModels(models,now,scope)).toEqual([models[1],models[0]]);
    expect(orderModels(models,now,'flow/flow_chat/other-shape')).toEqual(models);
    expect(orderModels(models,now+300001,scope)).toEqual(models);
    expect(stores.stream).toHaveBeenCalledOnce();
  }finally{resetProviderHealth();}
});
