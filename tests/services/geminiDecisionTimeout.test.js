import { Readable } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('undici', () => ({ Pool: class { request = request; } }));
vi.mock('../../src/config.js', () => ({ config: { requestTimeoutMs: 30_000 } }));
import { requestGeminiDecision } from '../../src/services/gemini.js';
import { requestShadowDecision } from '../../src/gateway/shadowDecisionTransport.js';

afterEach(() => {
  request.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('honors the advisory transport budget rather than the ordinary provider timeout', async () => {
  vi.stubEnv('GATEWAY_DECISION_SHADOW_GEMINI_KEY', 'fixture-project-key');
  const signal = new AbortController().signal;
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(signal);
  request.mockResolvedValueOnce({
    statusCode: 200, body: Readable.from([Buffer.from('{"option":"fixture"}')]),
  });
  await expect(requestShadowDecision({ question: 'fixture' })).resolves.toMatchObject({ status: 200 });
  expect(timeout).toHaveBeenCalledExactlyOnceWith(2500);
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ signal, path: '/v1beta/decisions' }));
});

it.each([0, -1, 8001, '2500', 10.5])('rejects an unsupported decision budget: %s', timeoutMs => {
  expect(() => requestGeminiDecision('fixture', {}, { timeoutMs })).toThrow('Decision timeout');
  expect(request).not.toHaveBeenCalled();
});
