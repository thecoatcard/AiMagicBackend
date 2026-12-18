import { beforeEach, describe, expect, it, vi } from 'vitest';

const stores = vi.hoisted(() => ({ getCredential: vi.fn(), embed: vi.fn(), batch: vi.fn() }));
vi.mock('../../src/db/credentials.js', () => ({ getActiveCredentialMaterial: stores.getCredential }));
vi.mock('../../src/services/gemini.js', () => ({ embedContent: stores.embed, batchEmbedContents: stores.batch }));

import { createGeminiEmbedDispatch } from '../../src/gateway/geminiEmbedAdapter.js';

const credentialId = 'eb97d533-4b5d-4111-aa80-e4b72c99360c';
const secret = 'fixture-credential-value';
const settings = {
  providerModel: 'gemini-embedding-001',
  texts: ['one'],
  dimensions: 2,
  maxResponseBytes: 4096,
};

function dispatch(overrides = {}, signal = new AbortController().signal) {
  return createGeminiEmbedDispatch({ ...settings, ...overrides })({ credentialId, signal });
}

beforeEach(() => {
  vi.resetAllMocks();
  stores.getCredential.mockResolvedValue(secret);
});

describe('createGeminiEmbedDispatch()', () => {
  it('resolves the active credential and normalizes a single embedding and observed usage', async () => {
    const signal = new AbortController().signal;
    stores.embed.mockResolvedValue({
      status: 200,
      data: {
        embedding: { values: [0.1, -0.2], ignored: 'provider data' },
        usageMetadata: { promptTokenCount: 3, totalTokenCount: 3, raw: 'provider data' },
      },
    });

    await expect(dispatch({}, signal)).resolves.toEqual({
      status: 'SUCCEEDED',
      value: { embeddings: [[0.1, -0.2]] },
      usage: { source: 'observed', inputTokens: 3, totalTokens: 3 },
    });
    expect(stores.getCredential).toHaveBeenCalledWith(credentialId);
    expect(stores.embed).toHaveBeenCalledWith(secret, settings.providerModel, 'one', undefined, {
      signal, maxResponseBytes: 4096, outputDimensionality: 2,
    });
    expect(stores.batch).not.toHaveBeenCalled();
  });

  it('keeps batch input order and copies the approved texts at preparation time', async () => {
    const texts = ['first', 'second'];
    const prepared = createGeminiEmbedDispatch({ ...settings, texts });
    const signal = new AbortController().signal;
    texts[0] = 'unapproved replacement';
    stores.batch.mockResolvedValue({
      status: 200,
      data: { embeddings: [{ values: [0, 1] }, { values: [2, 3] }] },
    });

    await expect(prepared({ credentialId, signal })).resolves.toEqual({
      status: 'SUCCEEDED', value: { embeddings: [[0, 1], [2, 3]] }, usage: null,
    });
    expect(stores.batch).toHaveBeenCalledWith(secret, settings.providerModel, ['first', 'second'], undefined, {
      signal, maxResponseBytes: 4096, outputDimensionality: 2,
    });
    expect(stores.embed).not.toHaveBeenCalled();
  });

  it('uses known failure for a disabled or missing credential and sends no provider request', async () => {
    stores.getCredential.mockResolvedValue(null);
    await expect(dispatch()).resolves.toEqual({ status: 'FAILED', usage: null, retryable: true });
    expect(stores.embed).not.toHaveBeenCalled();
  });

  it('keeps provider failures generic and drops invalid usage counters', async () => {
    stores.embed.mockResolvedValue({
      status: 429,
      data: { error: secret, usageMetadata: { totalTokenCount: -1, promptTokenCount: 0 } },
    });
    await expect(dispatch()).resolves.toEqual({ status: 'FAILED', usage: { source: 'observed', inputTokens: 0 },
      providerStatus: 429, providerErrorClass: 'RATE_LIMITED', providerRateScope: 'minute', retryable: true });
  });

  it.each([
    { status: 200, data: { embedding: { values: [0] } } },
    { status: 200, data: { embedding: { values: [0, NaN] } } },
    { status: 200, data: { embedding: { values: new Array(2) } } },
    { status: 200, data: { embedding: { values: [0, '0'] } } },
  ])('retains measured usage for a parsed but unusable vector', async providerResult => {
    stores.embed.mockResolvedValue({ ...providerResult, data: { ...providerResult.data, usageMetadata: { totalTokenCount: 4 } } });
    await expect(dispatch()).resolves.toEqual({ status: 'FAILED', usage: { source: 'observed', totalTokens: 4 } });
  });

  it('leaves a truncated or unreadable exchange ambiguous', async () => {
    stores.embed.mockResolvedValue({ status: 200, parseError: true });
    await expect(dispatch()).rejects.toThrow('Gemini embedding dispatch did not confirm an outcome');
  });

  it('rejects a partial batch', async () => {
    stores.batch.mockResolvedValue({ status: 200, data: { embeddings: [{ values: [0, 1] }] } });
    await expect(dispatch({ texts: ['one', 'two'] })).resolves.toEqual({ status: 'FAILED', usage: null });
  });

  it('uses a fixed error if the upstream exchange aborts or fails', async () => {
    stores.embed.mockRejectedValue(new Error(secret));
    await expect(dispatch()).rejects.toThrow(/^Gemini embedding dispatch did not confirm an outcome$/);
  });

  it('blocks aborted requests before and after credential lookup', async () => {
    const alreadyAborted = AbortSignal.abort(new Error(secret));
    await expect(dispatch({}, alreadyAborted)).rejects.toThrow(/^Gemini embedding dispatch did not confirm an outcome$/);
    expect(stores.getCredential).not.toHaveBeenCalled();

    const controller = new AbortController();
    stores.getCredential.mockImplementationOnce(async () => {
      controller.abort(new Error(secret));
      return secret;
    });
    await expect(dispatch({}, controller.signal)).rejects.toThrow(/^Gemini embedding dispatch did not confirm an outcome$/);
    expect(stores.embed).not.toHaveBeenCalled();
  });

  it.each([
    { providerModel: '../models/other' },
    { texts: [] },
    { texts: new Array(2) },
    { texts: ['  '] },
    { texts: Array(33).fill('x') },
    { texts: ['é'.repeat(32769)] },
    { dimensions: 0 },
    { dimensions: 3073 },
    { maxResponseBytes: 2 * 1024 * 1024 + 1 },
  ])('rejects invalid preparation input', overrides => {
    expect(() => createGeminiEmbedDispatch({ ...settings, ...overrides })).toThrow(TypeError);
    expect(stores.getCredential).not.toHaveBeenCalled();
  });
});
