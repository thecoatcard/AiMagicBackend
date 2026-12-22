import { beforeEach, describe, expect, it, vi } from 'vitest';

const stores = vi.hoisted(() => ({
  getCredential: vi.fn(),
  generate: vi.fn(),
}));

vi.mock('../../src/db/credentials.js', () => ({ getActiveCredentialMaterial: stores.getCredential }));
vi.mock('../../src/services/gemini.js', () => ({ generateContent: stores.generate }));

import { createGeminiTextDispatch } from '../../src/gateway/geminiTextAdapter.js';

const credentialId = 'eb97d533-4b5d-4111-aa80-e4b72c99360c';
const secret = 'fixture-encrypted-credential-material';
const settings = {
  providerModel: 'gemini-2.5-flash',
  text: 'Test prompt',
  maxOutputTokens: 40,
  maxResponseBytes: 4096,
};

const resultWithText = (text, finishReason = 'STOP') => ({
  status: 200,
  data: { candidates: [{ finishReason, content: { parts: [{ text }] } }] },
});

function dispatch(signal = new AbortController().signal) {
  return createGeminiTextDispatch(settings)({ credentialId, signal });
}

beforeEach(() => {
  vi.resetAllMocks();
  stores.getCredential.mockResolvedValue(secret);
  stores.generate.mockResolvedValue(resultWithText('Visible'));
});

describe('createGeminiTextDispatch()', () => {
  it('uses the selected active credential and returns only first-candidate text and bounded counters', async () => {
    const metadata = {
      promptTokenCount: 10,
      candidatesTokenCount: 0,
      totalTokenCount: 20,
      cachedContentTokenCount: -1,
      thoughtsTokenCount: 2_147_483_648,
      ignored: secret,
    };
    stores.generate.mockResolvedValue({
      status: 200,
      data: {
        candidates: [
          {
            finishReason: 'MAX_TOKENS',
            content: { parts: [{ text: 'Visible' }, { text: secret, thought: true }, { text: ' text' }] },
          },
          { finishReason: 'STOP', content: { parts: [{ text: secret }] } },
        ],
        usageMetadata: metadata,
      },
    });
    const signal = new AbortController().signal;

    await expect(dispatch(signal)).resolves.toEqual({
      status: 'SUCCEEDED',
      value: 'Visible text',
      finishReason: 'MAX_TOKENS',
      usage: { source: 'observed', inputTokens: 10, outputTokens: 0, totalTokens: 20 },
    });
    expect(stores.getCredential).toHaveBeenCalledExactlyOnceWith(credentialId);
    expect(stores.generate).toHaveBeenCalledExactlyOnceWith(
      secret, settings.providerModel, settings.text, { maxOutputTokens: settings.maxOutputTokens },
      undefined, { signal, maxResponseBytes: settings.maxResponseBytes },
    );
  });

  it('records confirmed HTTP failures without returning provider details', async () => {
    stores.generate.mockResolvedValue({
      status: 429,
      data: { error: { message: secret }, usageMetadata: { promptTokenCount: 7, candidatesTokenCount: '3' } },
    });
    await expect(dispatch()).resolves.toEqual({
      status: 'FAILED',
      usage: { source: 'observed', inputTokens: 7 },
      retryable: true,
      providerStatus: 429,
      providerErrorClass: 'RATE_LIMITED',
      providerRateScope: 'minute',
    });
    stores.generate.mockResolvedValue({ status: 503, data: null, parseError: true });
    await expect(dispatch()).resolves.toEqual({
      status: 'FAILED', usage: null, retryable: true, providerStatus: 503, providerErrorClass: 'OTHER',
    });
  });

  it('logs one safe reason line, with the request ID, for each known failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const requestId = '7eb7fae2-ad22-4106-831a-8a4945814aa2';
    const run = () => createGeminiTextDispatch(settings)({ requestId, credentialId, signal: new AbortController().signal });
    try {
      stores.getCredential.mockResolvedValueOnce(null);
      await run();
      stores.generate.mockResolvedValueOnce({ status: 400, data: { error: { message: secret } } });
      await expect(run()).resolves.toMatchObject({ status: 'FAILED', retryable: true, providerStatus: 400 });

      const context = { requestId, model: 'gemini-2.5-flash' };
      expect(warn.mock.calls).toEqual([
        ['[gateway] generate failed: credential_not_active', context],
        ['[gateway] generate failed: provider_status:400', context],
      ]);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    { status: 200, parseError: true, data: null },
    { status: 200, data: { candidates: [] } },
    { status: 200, data: { candidates: [{ content: { parts: [{ text: 'Partial' }] } }] } },
    resultWithText(secret),
    {
      status: 200,
      data: { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: secret, thought: 'true' }] } }] },
    },
  ])('treats incomplete or unsafe 2xx output as ambiguous', async result => {
    stores.generate.mockResolvedValue(result);
    await expect(dispatch()).rejects.toThrow('Gemini text dispatch did not confirm an outcome');
  });

  it.each([
    resultWithText('Blocked', 'SAFETY'),
    { status: 204, data: null },
    { status: 200, data: { promptFeedback: { blockReason: 'SAFETY' } } },
  ])('records a confirmed no-output reply as a non-retryable failure with measured usage', async result => {
    stores.generate.mockResolvedValueOnce({ ...result, data: { ...result.data, usageMetadata: { totalTokenCount: 4 } } });
    await expect(dispatch()).resolves.toEqual({ status: 'FAILED', usage: { source: 'observed', totalTokens: 4 } });
  });

  it('allows a fallback for a confirmed empty plain-text turn, not tool or media turns', async () => {
    stores.generate.mockResolvedValue(resultWithText('   '));
    await expect(dispatch()).resolves.toMatchObject({ status: 'FAILED', retryable: true, retryReason: 'empty_text' });
    for (const request of [{ tools: ['google_search'] }, { images: [{ mimeType: 'image/png', data: 'Zg==' }] },
      { functionDeclarations: [{ name:'run_app_tool', description:'fixture', parameters:{ type:'object' } }] },
      { history: [{ role:'user', toolResults:[{ id:'c1', name:'run_app_tool', result:{} }] }] }]) {
      const fn = createGeminiTextDispatch({ ...settings, request });
      await expect(fn({ credentialId, signal: new AbortController().signal }))
        .resolves.toEqual({ status: 'FAILED', usage: null });
    }
  });

  it('keeps missing credentials and storage errors from reaching the provider', async () => {
    stores.getCredential.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error(secret));
    await expect(dispatch()).resolves.toEqual({ status: 'FAILED', usage: null, retryable: true });
    // A storage or KMS failure happens before the request is sent, so it is retryable.
    await expect(dispatch()).resolves.toEqual({ status: 'FAILED', usage: null, retryable: true });
    expect(stores.generate).not.toHaveBeenCalled();
  });

  it('sanitizes transport errors', async () => {
    stores.generate.mockRejectedValue(new Error(secret));
    await expect(dispatch()).rejects.toThrow('Gemini text dispatch did not confirm an outcome');
  });

  it('stops before transport if cancelled before or during credential lookup', async () => {
    const alreadyAborted = new AbortController();
    alreadyAborted.abort(new Error(secret));
    await expect(dispatch(alreadyAborted.signal)).resolves.toEqual({ status: 'FAILED', usage: null, retryable: true });
    expect(stores.getCredential).not.toHaveBeenCalled();

    const pending = new AbortController();
    stores.getCredential.mockImplementationOnce(async () => {
      pending.abort(new Error(secret));
      return secret;
    });
    await expect(dispatch(pending.signal)).resolves.toEqual({ status: 'FAILED', usage: null, retryable: true });
    expect(stores.generate).not.toHaveBeenCalled();
  });

  it('classifies provider errors into a label and never returns the body', async () => {
    const cases = [
      [403, 'Your API key was reported as leaked.', 'KEY_LEAKED'],
      [403, 'Permission denied: Consumer has been suspended.', 'KEY_PERMISSION'],
      [403, 'Permission denied on resource models/x', 'OTHER'],
      [400, 'API key not valid. Please pass a valid API key.', 'KEY_INVALID'],
      [400, 'Developer instruction is not enabled for models/gemma-4-31b-it', 'MODEL_UNSUPPORTED'],
      [400, 'Request contains an invalid argument', 'OTHER'],
      [500, 'API key not valid', 'OTHER'],
    ];
    for (const [status, message, label] of cases) {
      stores.generate.mockResolvedValueOnce({ status, data: { error: { message } } });
      const outcome = await dispatch();
      expect(outcome.providerErrorClass).toBe(label);
      expect(JSON.stringify(outcome)).not.toContain(message);
    }
  });

  it('treats connect-phase errors as retryable and later errors as ambiguous', async () => {
    stores.generate.mockRejectedValueOnce(Object.assign(new Error(secret), { code: 'ECONNREFUSED' }));
    await expect(dispatch()).resolves.toEqual({ status: 'FAILED', usage: null, retryable: true });
    stores.generate.mockRejectedValueOnce(Object.assign(new Error(secret), { code: 'TIMEOUT', originalCode: 'UND_ERR_CONNECT_TIMEOUT' }));
    await expect(dispatch()).resolves.toEqual({ status: 'FAILED', usage: null, retryable: true });
    stores.generate.mockRejectedValueOnce(Object.assign(new Error(secret), { code: 'ECONNRESET' }));
    await expect(dispatch()).rejects.toThrow('Gemini text dispatch did not confirm an outcome');
    stores.generate.mockRejectedValueOnce(Object.assign(new Error(secret), { code: 'UND_ERR_BODY_TIMEOUT' }));
    await expect(dispatch()).rejects.toThrow('Gemini text dispatch did not confirm an outcome');
  });

  it.each([
    { providerModel: 'models/gemini-2.5-flash' },
    { providerModel: 'gemini-2.5-flash?alt=media' },
    { providerModel: 'gemini-2.5-flash%2Fother' },
    { text: '   ' },
    { maxOutputTokens: 0 },
    { maxOutputTokens: 1.5 },
    { maxResponseBytes: 0 },
    { maxResponseBytes: 2 * 1024 * 1024 + 1 },
  ])('requires an exact model identifier and explicit bounds', overrides => {
    expect(() => createGeminiTextDispatch({ ...settings, ...overrides })).toThrow(TypeError);
  });
});
