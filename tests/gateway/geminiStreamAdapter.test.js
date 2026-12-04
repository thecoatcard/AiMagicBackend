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

  it('treats a provider refusal as a known failure', async () => {
    const body = upstreamWith(line(['x'], { finishReason: 'SAFETY' }));
    stores.stream.mockResolvedValue({ status: 200, bodyStream: body });
    expect(await run(makeSink())).toEqual({ status: 'FAILED', usage: null });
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
