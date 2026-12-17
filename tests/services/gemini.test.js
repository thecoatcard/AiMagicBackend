import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Readable } from 'node:stream';

// vi.hoisted ensures this variable is accessible inside vi.mock factories
// (which are hoisted above top-level const declarations by vitest)
const mockPool = vi.hoisted(() => ({ instance: null }));

vi.mock('undici', () => ({
  Pool: vi.fn().mockImplementation(function() {
    mockPool.instance = this;
    this.request = vi.fn();
  }),
}));
vi.mock('../../src/config.js', () => ({
  config: { requestTimeoutMs: 30000 },
}));

import { Pool } from 'undici';

describe('non-stream provider caller cancellation', () => {
  it('does not dispatch when caller already disconnected', async () => {
    mockPool.instance.request.mockClear();
    const signal = AbortSignal.abort(new Error('fixture client disconnected'));
    await expect(generateContent('key', 'model', 'hello', {}, 5000, { signal })).rejects.toBe(signal.reason);
    expect(mockPool.instance.request).not.toHaveBeenCalled();
  });

  it.each([undefined, 4096])('preserves caller cancellation while reading response body (%s)', async maxResponseBytes => {
    const controller = new AbortController();
    const reason = new Error('fixture client disconnected');
    const read = async () => {
      controller.abort(reason);
      throw new DOMException('Aborted', 'AbortError');
    };
    const body = { json: read, dump: vi.fn(), destroy: vi.fn(), async *[Symbol.asyncIterator]() { await read(); } };
    mockPool.instance.request.mockResolvedValueOnce({ statusCode: 200, body });
    await expect(generateContent('key', 'model', 'hello', {}, 5000,
      { signal: controller.signal, maxResponseBytes })).rejects.toBe(reason);
    expect(body.destroy).toHaveBeenCalledTimes(1);
    expect(body.dump).not.toHaveBeenCalled();
  });

  it('keeps caller abort distinct even if transport reports a timeout', async () => {
    const controller = new AbortController();
    mockPool.instance.request.mockImplementationOnce(async ({ signal }) => {
      controller.abort();
      expect(signal.aborted).toBe(true);
      throw new DOMException('Timed out', 'TimeoutError');
    });
    await expect(generateContent('key', 'model', 'hello', {}, 5000,
      { signal: controller.signal })).rejects.toBe(controller.signal.reason);
  });
});
import { generateContent, embedContent, batchEmbedContents, streamGenerateContent } from '../../src/services/gemini.js';

describe.each([generateContent, streamGenerateContent])('%s chat transport', send => {
  async function body(model, options) {
    mockPool.instance.request.mockResolvedValueOnce({ statusCode: 200, body: { json: async () => ({}) } });
    await send('key', model, '', options);
    return JSON.parse(mockPool.instance.request.mock.calls.at(-1)[0].body);
  }

  it('sends hi at minimal thinking on Flash Lite 3.5 and preserves the other budget modes', async () => {
    const options = { parts: [{ text: 'hi' }], thinkingBudget: 0 };
    const request = await body('gemini-3.5-flash-lite', options);
    expect(request.contents).toEqual([{ role: 'user', parts: options.parts }]);
    expect(request.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'MINIMAL' });
    expect((await body('gemini-2.5-flash', options)).generationConfig.thinkingConfig).toEqual({ thinkingBudget: 0 });
    expect((await body('gemini-3.5-flash-lite', { ...options, thinkingBudget: 8192 })).generationConfig.thinkingConfig)
      .toEqual({ thinkingBudget: 8192 });
    expect((await body('gemini-3.5-flash-lite', { parts: options.parts })).generationConfig).not.toHaveProperty('thinkingConfig');
  });

  it('keeps declarations, call signatures and result IDs intact for legacy function turns', async () => {
    const call = { id: 'call_1', name: 'lookup', args: { item: 'blue' } };
    const history = [
      { role: 'user', parts: [{ text: 'look up blue' }] },
      { role: 'model', parts: [{ functionCall: call, thoughtSignature: 'signed' }] },
      { role: 'function', parts: [{ functionResponse: { id: call.id, name: call.name, response: { output: 'Z41' } } }] },
    ];
    const tools = [{ functionDeclarations: [{ name: 'lookup', parametersJsonSchema: { type: 'object' } }] }];
    const toolConfig = { functionCallingConfig: { mode: 'AUTO' } };
    const parts = [{ text: 'Continue.' }];
    const request = await body('gemini-3.5-flash-lite', { history, tools, toolConfig, parts, thinkingBudget: 0 });
    expect(request).toMatchObject({ tools, toolConfig });
    expect(request.contents).toEqual([history[0], history[1], { ...history[2], role: 'user' }, { role: 'user', parts }]);
    expect(history[2].role).toBe('function');
  });
});

describe('gemini service — module initialisation', () => {
  it('constructs Pool with the correct base URL', () => {
    expect(Pool).toHaveBeenCalledWith(
      'https://generativelanguage.googleapis.com',
      expect.any(Object)
    );
  });
});

describe('streamGenerateContent() cancellation', () => {
  it('passes the client signal to the transport and preserves the abort reason', async () => {
    const controller = new AbortController();
    const reason = Object.assign(new Error('Client disconnected'), { code: 'CLIENT_DISCONNECTED' });
    mockPool.instance.request.mockImplementationOnce(({ signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    }));

    const pending = streamGenerateContent('key', 'model', 'hello', {}, 5000, { signal: controller.signal });
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
  });

  it('still reports provider timeouts as TIMEOUT', async () => {
    mockPool.instance.request.mockRejectedValueOnce(new DOMException('Timed out', 'TimeoutError'));

    await expect(streamGenerateContent('key', 'model', 'hello')).rejects.toMatchObject({ code: 'TIMEOUT' });
  });
});

describe('generateContent() — parseError', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns data: null and parseError: true when upstream body is not JSON', async () => {
    mockPool.instance.request.mockResolvedValue({
      statusCode: 200,
      body: {
        json: vi.fn().mockRejectedValue(new SyntaxError('Unexpected token')),
        dump: vi.fn().mockResolvedValue(undefined),
      },
    });

    const result = await generateContent('key', 'model', 'hello');
    expect(result.data).toBeNull();
    expect(result.parseError).toBe(true);
    expect(result.status).toBe(200);
  });

  it('returns parsed data on valid JSON response', async () => {
    const payload = { candidates: [{ content: { parts: [{ text: 'Hi' }] } }] };
    mockPool.instance.request.mockResolvedValue({
      statusCode: 200,
      body: {
        json: vi.fn().mockResolvedValue(payload),
        dump: vi.fn().mockResolvedValue(undefined),
      },
    });

    const result = await generateContent('key', 'model', 'hello');
    expect(result.data).toEqual(payload);
    expect(result.parseError).toBeUndefined();
  });

  it('throws with code TIMEOUT on AbortError', async () => {
    const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
    mockPool.instance.request.mockRejectedValue(abortErr);

    await expect(generateContent('key', 'model', 'hello')).rejects.toMatchObject({ code: 'TIMEOUT' });
  });

  it('passes custom timeoutMs — signal is an AbortSignal', async () => {
    mockPool.instance.request.mockResolvedValue({
      statusCode: 200,
      body: { json: vi.fn().mockResolvedValue({}), dump: vi.fn() },
    });

    await generateContent('key', 'model', 'hello', {}, 5000);
    const callArgs = mockPool.instance.request.mock.calls[0][0];
    expect(callArgs.signal).toBeTruthy();
    expect(typeof callArgs.signal.aborted).toBe('boolean');
  });
});

describe('embedContent() — parseError', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('returns data: null and parseError: true when upstream body is not JSON', async () => {
    mockPool.instance.request.mockResolvedValue({
      statusCode: 503,
      body: {
        json: vi.fn().mockRejectedValue(new SyntaxError('bad json')),
        dump: vi.fn().mockResolvedValue(undefined),
      },
    });

    const result = await embedContent('key', 'embedding-model', 'text');
    expect(result.data).toBeNull();
    expect(result.parseError).toBe(true);
    expect(result.status).toBe(503);
  });
});

describe('generateContent() with bounded transport', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('parses exactly the allowed number of bytes and propagates external cancellation', async () => {
    const bytes = Buffer.from('{"text":"Café"}');
    const controller = new AbortController();
    mockPool.instance.request.mockResolvedValue({ statusCode: 200, body: Readable.from([bytes]) });

    const result = await generateContent('key', 'model', 'hello', {}, 5000, {
      signal: controller.signal,
      maxResponseBytes: bytes.byteLength,
    });

    expect(result).toMatchObject({ status: 200, data: { text: 'Café' } });
    const request = mockPool.instance.request.mock.calls[0][0];
    controller.abort();
    expect(request.signal.aborted).toBe(true);
    expect(request.path).toBe('/v1beta/models/model:generateContent');
  });

  it('destroys an oversized response without reading its next chunk', async () => {
    const readNext = vi.fn();
    const destroy = vi.fn();
    const body = {
      destroy,
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('{"text":');
        yield Buffer.from('"hello"}');
        readNext();
      },
    };
    mockPool.instance.request.mockResolvedValue({ statusCode: 200, body });

    const result = await generateContent('key', 'model', 'hello', {}, 5000, { maxResponseBytes: 10 });

    expect(result).toMatchObject({ status: 200, data: null, parseError: true });
    expect(destroy).toHaveBeenCalledOnce();
    expect(readNext).not.toHaveBeenCalled();
  });

  it('rejects malformed UTF-8 without trying to drain the body', async () => {
    const body = Readable.from([Buffer.concat([Buffer.from('{"text":"'), Buffer.from([0xff]), Buffer.from('"}')])]);
    mockPool.instance.request.mockResolvedValue({ statusCode: 200, body });

    const result = await generateContent('key', 'model', 'hello', {}, 5000, { maxResponseBytes: 128 });

    expect(result).toMatchObject({ status: 200, data: null, parseError: true });
    expect(body.destroyed).toBe(true);
  });
});

describe('batchEmbedContents() — parseError', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('returns data: null and parseError: true when upstream body is not JSON', async () => {
    mockPool.instance.request.mockResolvedValue({
      statusCode: 500,
      body: {
        json: vi.fn().mockRejectedValue(new SyntaxError('bad json')),
        dump: vi.fn().mockResolvedValue(undefined),
      },
    });

    const result = await batchEmbedContents('key', 'embedding-model', ['a', 'b']);
    expect(result.data).toBeNull();
    expect(result.parseError).toBe(true);
  });
});

describe('embedding requests with bounded transport', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it.each([
    ['embedContent', embedContent, 'one', { content: { parts: [{ text: 'one' }] }, outputDimensionality: 3 }],
    ['batchEmbedContents', batchEmbedContents, ['one', 'two'], {
      requests: ['one', 'two'].map(text => ({
        model: 'models/embedding-model', content: { parts: [{ text }] }, outputDimensionality: 3,
      })),
    }],
  ])('passes cancellation, a byte limit, and explicit dimensions to %s', async (action, call, input, expectedBody) => {
    const controller = new AbortController();
    const bytes = Buffer.from('{}');
    mockPool.instance.request.mockResolvedValue({ statusCode: 200, body: Readable.from([bytes]) });
    const transport = { signal: controller.signal, maxResponseBytes: 2, outputDimensionality: 3 };

    await expect(call('key', 'embedding-model', input, 5000, transport))
      .resolves.toMatchObject({ status: 200, data: {} });
    const request = mockPool.instance.request.mock.calls[0][0];
    expect(request.path).toBe(`/v1beta/models/embedding-model:${action}`);
    expect(JSON.parse(request.body)).toEqual(expectedBody);
    controller.abort();
    expect(request.signal.aborted).toBe(true);

    const oversized = Readable.from([Buffer.from('{"large":true}')]);
    mockPool.instance.request.mockResolvedValue({ statusCode: 200, body: oversized });
    await expect(call('key', 'embedding-model', input, 5000, { ...transport, signal: undefined }))
      .resolves.toMatchObject({ status: 200, data: null, parseError: true });
    expect(oversized.destroyed).toBe(true);
  });

  it('preserves the legacy request body when no transport options are supplied', async () => {
    mockPool.instance.request.mockResolvedValue({
      statusCode: 200, body: { json: vi.fn().mockResolvedValue({}) },
    });
    await embedContent('key', 'legacy-model', 'legacy text');
    await batchEmbedContents('key', 'legacy-model', ['legacy text']);
    expect(mockPool.instance.request.mock.calls.map(([request]) => JSON.parse(request.body))).toEqual([
      { content: { parts: [{ text: 'legacy text' }] } },
      { requests: [{ model: 'models/legacy-model', content: { parts: [{ text: 'legacy text' }] } }] },
    ]);
  });
});

describe('generateContent after response headers', () => {
  function responseBody(read) {
    return {
      destroy: vi.fn(), dump: vi.fn().mockResolvedValue(undefined), json: vi.fn(read),
      async *[Symbol.asyncIterator]() { yield await read(); },
    };
  }

  it.each([false, true])('classifies a body timeout and closes the body (bounded=%s)', async bounded => {
    const body = responseBody(async () => {
      throw Object.assign(new Error('Body exceeded deadline'), { code: 'UND_ERR_BODY_TIMEOUT' });
    });
    mockPool.instance.request.mockResolvedValueOnce({ statusCode: 200, body });
    await expect(generateContent('key', 'model', 'hello', {}, 5000, bounded ? { maxResponseBytes: 64 } : {}))
      .rejects.toMatchObject({ code: 'TIMEOUT', originalCode: 'UND_ERR_BODY_TIMEOUT' });
    expect(body.destroy).toHaveBeenCalledOnce();
    expect(body.dump).not.toHaveBeenCalled();
  });

  it('recognizes a post-header deadline even if the transport wraps the reason', async () => {
    let deadline;
    const body = responseBody(() => new Promise((resolve, reject) => {
      const fail = () => reject(Object.assign(new Error('Wrapped abort'), { code: 'UND_ERR_ABORTED' }));
      if (deadline.aborted) fail();
      else deadline.addEventListener('abort', fail, { once: true });
    }));
    mockPool.instance.request.mockImplementationOnce(async ({ signal }) => {
      deadline = signal;
      return { statusCode: 200, body };
    });
    await expect(generateContent('key', 'model', 'hello', {}, 10, { maxResponseBytes: 64 }))
      .rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(body.destroy).toHaveBeenCalledOnce();
    expect(body.dump).not.toHaveBeenCalled();
  });

  it.each([false, true])('propagates caller cancellation (bounded=%s)', async bounded => {
    const caller = new AbortController();
    const reason = new Error('Caller cancelled');
    const body = responseBody(async () => {
      caller.abort(reason);
      throw new DOMException('Aborted while reading', 'AbortError');
    });
    mockPool.instance.request.mockResolvedValueOnce({ statusCode: 200, body });
    const transport = { signal: caller.signal, ...(bounded && { maxResponseBytes: 64 }) };
    await expect(generateContent('key', 'model', 'hello', {}, undefined, transport)).rejects.toBe(reason);
    expect(body.destroy).toHaveBeenCalledOnce();
    expect(body.dump).not.toHaveBeenCalled();
  });

  it('still reports malformed bounded JSON as a parse error', async () => {
    const body = responseBody(async () => Buffer.from('{not json}'));
    mockPool.instance.request.mockResolvedValueOnce({ statusCode: 200, body });
    await expect(generateContent('key', 'model', 'hello', {}, 5000, { maxResponseBytes: 64 }))
      .resolves.toMatchObject({ status: 200, data: null, parseError: true });
    expect(body.destroy).toHaveBeenCalledOnce();
  });
});
