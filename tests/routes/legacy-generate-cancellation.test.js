import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/services/orchestrator.js', () => ({ runGenerate: vi.fn(), runEmbed: vi.fn() }));
vi.mock('../../src/middleware/rateLimiter.js', () => ({ checkUserRateLimit: vi.fn(), refundQuota: vi.fn(async () => {}) }));
vi.mock('../../src/middleware/systemChecks.js', () => ({ checkGenerationEnabled: vi.fn() }));
vi.mock('../../src/services/fileParsers.js', () => ({ parseFilesToContent: vi.fn() }));
vi.mock('../../src/redis/modelConfig.js', () => ({ ALL_SUPPORTED_MODELS: [], getActiveFallbackModels: vi.fn() }));

import { generateRoutes } from '../../src/routes/generate.js';
import { runGenerate, runEmbed } from '../../src/services/orchestrator.js';
import { refundQuota } from '../../src/middleware/rateLimiter.js';

async function fixture(path = '/v1/generate') {
  let handler;
  await generateRoutes({ post(url, _contract, fn) { if (url === path) handler = fn; } });
  const raw = Object.assign(new EventEmitter(), { writableEnded: false, destroyed: false });
  const reply = { raw, hijack: vi.fn(), status: vi.fn() };
  const request = { body: { prompt: 'fixture' }, user: { email: 'fixture@example.test' }, raw: new EventEmitter() };
  vi.clearAllMocks();
  return { raw, request, reply, handler };
}

it('stops a legacy embedding request on disconnect without replaying or refunding', async () => {
  const { raw, request, reply, handler } = await fixture('/v1/embeddings');
  request.body = { text: 'fixture' };
  runEmbed.mockImplementationOnce(({ signal }) => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve({ error: 'cancelled', httpStatus: 499 }), { once: true });
  }));
  const pending = handler(request, reply);
  raw.emit('close');
  await expect(pending).resolves.toBeUndefined();
  expect(runEmbed).toHaveBeenCalledOnce();
  expect(raw.listenerCount('close')).toBe(0);
  expect(reply.hijack).toHaveBeenCalledOnce();
  expect(refundQuota).not.toHaveBeenCalled();
});

describe('legacy HTTP generate reply lifecycle', () => {
  it('aborts generation on unfinished response close, removes listener, and does not issue a refund or response', async () => {
    const { raw, request, reply, handler } = await fixture();
    runGenerate.mockImplementationOnce(({ signal }) => new Promise(resolve => {
      signal.addEventListener('abort', () => resolve({ error: 'cancelled', httpStatus: 499 }), { once: true });
    }));
    const pending = handler(request, reply);
    const { signal } = runGenerate.mock.calls[0][0];
    request.raw.emit('close'); // normal request body completion is not a disconnect
    expect(signal.aborted).toBe(false);
    raw.emit('close');
    await expect(pending).resolves.toBeUndefined();
    expect(signal.aborted).toBe(true);
    expect(raw.listenerCount('close')).toBe(0);
    expect(reply.hijack).toHaveBeenCalledTimes(1);
    expect(reply.status).not.toHaveBeenCalled();
    expect(refundQuota).not.toHaveBeenCalled();
  });

  it('keeps normal response and existing upstream error refund behavior', async () => {
    const { raw, request, reply, handler } = await fixture();
    runGenerate.mockImplementationOnce(async ({ signal }) => {
      raw.writableEnded = true;
      raw.emit('close');
      expect(signal.aborted).toBe(false);
      return { error: 'upstream fixture', code: 'UPSTREAM_ERROR', httpStatus: 502 };
    });
    expect(await handler(request, reply)).toEqual({ error: 'upstream fixture', code: 'UPSTREAM_ERROR' });
    expect(raw.listenerCount('close')).toBe(0);
    expect(reply.status).toHaveBeenCalledWith(502);
    expect(reply.hijack).not.toHaveBeenCalled();
    expect(refundQuota).toHaveBeenCalledExactlyOnceWith('fixture@example.test', 1, undefined);
  });
});
