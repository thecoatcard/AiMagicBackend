import { once } from 'node:events';
import { request } from 'node:http';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { buildTestServer, makeToken } from './helpers/setup.js';
import { config } from '../../src/config.js';
import { logRequest } from '../../src/db/logger.js';
import { recordFailure, recordSuccess } from '../../src/redis/modelHealth.js';
import { requestsTotal } from '../../src/metrics/index.js';
import { returnKey } from '../../src/redis/keyPool.js';
import { streamGenerateContent } from '../../src/services/gemini.js';

it('cancels an idle upstream when the legacy SSE client disconnects and retains genuine usage', async () => {
  const app = await buildTestServer();
  const upstream = new PassThrough();
  vi.mocked(logRequest).mockClear();
  vi.mocked(requestsTotal.inc).mockClear();
  vi.mocked(recordSuccess).mockClear();
  const originalIdleTimeout = config.streamIdleTimeoutMs;
  let client;

  try {
    // Keep the provider idle timer longer than the test deadline so it cannot
    // cause a false pass. The provider remains open once it sends its usage frame.
    config.streamIdleTimeoutMs = 30_000;
    vi.mocked(streamGenerateContent).mockResolvedValueOnce({ status: 200, bodyStream: upstream });

    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const payload = JSON.stringify({ prompt: 'Hello', model: 'test-model' });
    const signal = AbortSignal.timeout(3000);
    client = request(`${address}/v1/generate/stream`, {
      agent: false,
      method: 'POST',
      headers: {
        authorization: `Bearer ${makeToken()}`,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      },
    });
    const received = once(client, 'response', { signal });
    client.end(payload);
    const [response] = await received;

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('text/event-stream');
    expect(upstream.destroyed).toBe(false);

    const upstreamError = once(upstream, 'error', { signal });
    let body = '';
    response.on('data', chunk => { body += chunk.toString(); });
    upstream.write('data: {"usageMetadata":{"totalTokenCount":7,"private":"do not store"}}\n\n');
    upstream.write('data: {"usageMetadata":{"totalTokenCount":99}');
    await vi.waitFor(() => expect(body).toContain('totalTokenCount":99'));
    response.destroy();

    const [error] = await upstreamError;
    expect(error).toMatchObject({ code: 'CLIENT_DISCONNECTED' });
    expect(upstream.destroyed).toBe(true);
    await vi.waitFor(() => expect(logRequest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      status: 'cancelled', operation: 'generation', usage_metadata: { totalTokenCount: 7 },
    })));
    expect(requestsTotal.inc).toHaveBeenCalledExactlyOnceWith({ model: 'test-model', status: 'cancelled' });
    expect(recordSuccess).not.toHaveBeenCalled();
  } finally {
    config.streamIdleTimeoutMs = originalIdleTimeout;
    client?.destroy();
    upstream.destroy();
    await app.close();
  }
});

it('aborts the in-flight provider request before legacy SSE headers and returns its key', async () => {
  const app = await buildTestServer();
  const provider = vi.mocked(streamGenerateContent);
  provider.mockClear();
  vi.mocked(returnKey).mockClear();
  vi.mocked(recordFailure).mockClear();
  vi.mocked(logRequest).mockClear();
  let entered;
  let aborted;
  let client;
  const upstreamStarted = new Promise(resolve => { entered = resolve; });
  const upstreamAborted = new Promise(resolve => { aborted = resolve; });

  provider.mockImplementationOnce((_key, _model, _prompt, _options, _timeout, { signal }) =>
    new Promise((_, reject) => {
      signal.addEventListener('abort', () => {
        aborted(signal.reason);
        reject(signal.reason);
      }, { once: true });
      entered();
    }));

  try {
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const payload = JSON.stringify({ prompt: 'Hello', model: 'test-model' });
    client = request(`${address}/v1/generate/stream`, {
      agent: false,
      method: 'POST',
      signal: AbortSignal.timeout(3000),
      headers: {
        authorization: `Bearer ${makeToken()}`,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      },
    });
    const responded = vi.fn();
    client.once('response', responded);
    const closed = once(client, 'close');
    client.on('error', () => {});
    // If the client closes before reaching the provider, fail rather than hang.
    client.end(payload);
    await Promise.race([upstreamStarted, closed.then(() => { throw new Error('Provider was not reached'); })]);
    expect(responded).not.toHaveBeenCalled();
    client.destroy();

    await vi.waitFor(() => expect(logRequest).toHaveBeenCalledWith(expect.objectContaining({ status: 'cancelled' })));
    await expect(upstreamAborted).resolves.toMatchObject({ code: 'CLIENT_DISCONNECTED' });
    expect(provider).toHaveBeenCalledOnce();
    expect(vi.mocked(logRequest).mock.calls[0][0]).not.toHaveProperty('usage_metadata');
    expect(returnKey).toHaveBeenCalledExactlyOnceWith('test-key');
    expect(recordFailure).not.toHaveBeenCalled();
  } finally {
    client?.destroy();
    await app.close();
  }
});
