import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { request, getActive, getLegacy } = vi.hoisted(() => ({
  request: vi.fn(), getActive: vi.fn(), getLegacy: vi.fn(),
}));
vi.mock('undici', () => ({ Pool: class { request = request; } }));
vi.mock('../../src/db/credentials.js', async importOriginal => ({
  ...await importOriginal(), getActiveCredentialMaterial: getActive, getLegacyCredentialMaterial: getLegacy,
}));

import { config } from '../../src/config.js';
import { GATEWAY_CAPABILITY_PROFILES as profiles } from '../../src/gateway/capabilityPolicy.js';
import { createGatewayWiring } from '../../src/gateway/gatewayWiring.js';
import { createGeminiTextDispatch } from '../../src/gateway/geminiTextAdapter.js';
import { generateContent, requestGeminiDecision } from '../../src/services/gemini.js';

const credentialId = 'dcb3fcb8-6dfa-4b5e-abe0-2c9b358dba9b';
const fixtureKey = 'fixture-key-not-a-real-provider-key';
const response = () => ({
  statusCode: 200, body: Readable.from([Buffer.from(JSON.stringify({
    candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'fixture answer' }] } }],
  }))]),
});
const originalLegacyMode = config.legacyCredentialMode;
const settings = { providerModel: 'gemini-2.5-flash', text: 'fixture', maxOutputTokens: 20, maxResponseBytes: 4096 };
const wiring = createGatewayWiring({ selectCredential: async () => credentialId, fastPathFor: () => false });

async function prepare(operation, signal) {
  const profile = profiles.flow[operation];
  return wiring.prepare({
    user: { product: 'flow', email: 'fixture@example.test', installationId: 'fixture' },
    profile, signal, input: { operation, model: 'text_fast', tools: [], input: { text: 'fixture prompt' } },
  });
}

beforeEach(() => {
  request.mockReset();
  getActive.mockReset().mockResolvedValue(fixtureKey);
  getLegacy.mockReset().mockResolvedValue(fixtureKey);
});
afterEach(() => {
  config.legacyCredentialMode = originalLegacyMode;
  vi.restoreAllMocks();
});

describe('gateway non-stream backup transport deadline', () => {
  it.each(['flow_chat', 'flow_cleanup'])('passes the actual profile through wiring, dispatch and Undici for %s', async operation => {
    const signal = new AbortController().signal;
    request.mockResolvedValueOnce(response());
    const prepared = await prepare(operation, signal);
    const profile = profiles.flow[operation];
    expect(prepared.maxProviderMs).toBe(profile.maxProviderMs);
    await expect(prepared.dispatch({ credentialId, signal })).resolves.toMatchObject({ status: 'SUCCEEDED', value: 'fixture answer' });
    const expected = Math.max(config.requestTimeoutMs, 130_000, profile.maxProviderMs + 10_000);
    expect(request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      path: expect.stringContaining(':generateContent'), signal, headersTimeout: expected, bodyTimeout: expected,
    }));
    if (operation === 'flow_chat') expect(expected).toBeGreaterThanOrEqual(610_000);
  });

  it('preserves authoritative cancellation and does not retry an unresolved post-dispatch timeout', async () => {
    const controller = new AbortController();
    const prepared = await prepare('flow_chat', controller.signal);
    const observeDocumentTimeout = vi.fn();
    request.mockImplementationOnce(async ({ signal }) => {
      expect(signal).toBe(controller.signal);
      controller.abort(new DOMException('fixture deadline', 'TimeoutError'));
      throw Object.assign(new Error('fixture transport timeout'), { code: 'UND_ERR_HEADERS_TIMEOUT' });
    });
    await expect(prepared.dispatch({ credentialId, signal: controller.signal, observeDocumentTimeout }))
      .rejects.toThrow('Gemini text dispatch did not confirm an outcome');
    expect(request).toHaveBeenCalledOnce();
    expect(observeDocumentTimeout).toHaveBeenCalledOnce();
  });

  it('rejects successful-looking output if the gateway signal aborts during body read', async () => {
    const controller = new AbortController();
    const prepared = await prepare('flow_chat', controller.signal);
    const destroy = vi.fn();
    request.mockResolvedValueOnce({ statusCode: 200, body: {
      destroy,
      async *[Symbol.asyncIterator]() {
        controller.abort(new DOMException('fixture deadline', 'TimeoutError'));
        yield Buffer.from('{"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"late result"}]}}]}');
      },
    } });
    await expect(prepared.dispatch({ credentialId, signal: controller.signal })).rejects.toThrow('Gemini text dispatch did not confirm an outcome');
    expect(destroy).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
  });

  it.each([0, -10, 600_001, 1.25, '600000'])('rejects an invalid internal profile limit: %s', maxProviderMs => {
    expect(() => createGeminiTextDispatch({ ...settings, maxProviderMs })).toThrow(TypeError);
    expect(request).not.toHaveBeenCalled();
  });

  it('rejects a backup deadline without a server-owned signal', async () => {
    await expect(generateContent(fixtureKey, 'gemini-2.5-flash', 'fixture', {}, undefined,
      { providerDeadlineMs: 600_000, keyIsMaterial: true })).rejects.toThrow('Invalid gateway stream deadline');
    expect(request).not.toHaveBeenCalled();
  });

  it('does not extend or restrict a legacy caller explicit timeout, including above 600s', async () => {
    request.mockResolvedValueOnce({ statusCode: 200, body: { json: async () => ({ fixture: true }) } });
    const actual = new AbortController().signal;
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(actual);
    await expect(generateContent(fixtureKey, 'gemini-2.5-flash', 'fixture', {}, 700_000)).resolves.toMatchObject({ status: 200 });
    expect(timeout).toHaveBeenCalledExactlyOnceWith(700_000);
    const sent = request.mock.calls[0][0];
    expect(sent.signal).toBe(actual);
    expect(sent).not.toHaveProperty('headersTimeout');
    expect(sent).not.toHaveProperty('bodyTimeout');
  });

  it('keeps the legacy explicit deadline starting after credential resolution', async () => {
    config.legacyCredentialMode = 'encrypted';
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    let release;
    getLegacy.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    request.mockResolvedValueOnce({ statusCode: 200, body: { json: async () => ({ fixture: true }) } });
    const pending = generateContent(credentialId, 'gemini-2.5-flash', 'fixture', {}, 15_000);
    expect(getLegacy).toHaveBeenCalledExactlyOnceWith(credentialId);
    expect(timeout).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    release(fixtureKey);
    await pending;
    expect(timeout).toHaveBeenCalledExactlyOnceWith(15_000);
    expect(request.mock.calls[0][0].headers['x-goog-api-key']).toBe(fixtureKey);
  });

  it('keeps an aborted legacy caller from dispatching after credential resolution', async () => {
    config.legacyCredentialMode = 'encrypted';
    const controller = new AbortController();
    getLegacy.mockImplementationOnce(async () => {
      controller.abort(new Error('fixture cancellation'));
      return fixtureKey;
    });
    await expect(generateContent(credentialId, 'gemini-2.5-flash', 'fixture', {}, 15_000, { signal: controller.signal }))
      .rejects.toBe(controller.signal.reason);
    expect(request).not.toHaveBeenCalled();
  });

  it('does not override Decision backup transport timers', async () => {
    request.mockResolvedValueOnce({ statusCode: 200, body: Readable.from([Buffer.from('{"option":"fixture"}')]) });
    await expect(requestGeminiDecision(fixtureKey, { question: 'fixture' }, { timeoutMs: 1500 })).resolves.toMatchObject({ status: 200 });
    expect(request.mock.calls[0][0]).not.toHaveProperty('headersTimeout');
    expect(request.mock.calls[0][0]).not.toHaveProperty('bodyTimeout');
  });
});
