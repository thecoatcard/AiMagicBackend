import { beforeEach, describe, expect, it, vi } from 'vitest';

const stores = vi.hoisted(() => ({ getCredential: vi.fn(), generate: vi.fn() }));
vi.mock('../../src/db/credentials.js', () => ({ getActiveCredentialMaterial: stores.getCredential }));
vi.mock('../../src/services/gemini.js', () => ({ generateContent: stores.generate }));

import { createGeminiSpeakDispatch, pcmToWav } from '../../src/gateway/geminiSpeakAdapter.js';

const credentialId = 'eb97d533-4b5d-4111-aa80-e4b72c99360c';
const settings = { providerModel: 'gemini-3.1-flash-tts-preview', text: 'Hello there', maxResponseBytes: 1024 * 1024 };
const run = () => createGeminiSpeakDispatch(settings)({ credentialId, signal: new AbortController().signal });

beforeEach(() => {
  vi.resetAllMocks();
  stores.getCredential.mockResolvedValue('fixture-credential-value');
});

describe('createGeminiSpeakDispatch()', () => {
  it('asks for audio and returns the clip as a WAV file', async () => {
    const pcm = Buffer.from([1, 0, 2, 0, 3, 0]);
    stores.generate.mockResolvedValue({
      status: 200,
      data: {
        candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: pcm.toString('base64') } }] } }],
        usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 9, totalTokenCount: 13 },
      },
    });

    const result = await run();
    const [, model, prompt, options] = stores.generate.mock.calls[0];
    expect(model).toBe(settings.providerModel);
    expect(prompt.endsWith('Hello there')).toBe(true);
    expect(options.responseModalities).toEqual(['AUDIO']);
    expect(result).toMatchObject({ status: 'SUCCEEDED', value: { mimeType: 'audio/wav', sampleRate: 24000 } });
    expect(result.usage).toEqual({ source: 'observed', inputTokens: 4, outputTokens: 9, totalTokens: 13 });
    const wav = Buffer.from(result.value.audio, 'base64');
    expect(wav.subarray(0, 4).toString()).toBe('RIFF');
    expect(wav.length).toBe(44 + pcm.length);
    expect(wav.readUInt32LE(24)).toBe(24000);
  });

  it('fails retryably on a provider quota error', async () => {
    stores.generate.mockResolvedValue({ status: 429, data: { error: { status: 'RESOURCE_EXHAUSTED' } } });
    await expect(run()).resolves.toMatchObject({ status: 'FAILED', retryable: true, providerStatus: 429 });
  });

  it('rejects a reply without audio', async () => {
    stores.generate.mockResolvedValue({ status: 200, data: { candidates: [{ content: { parts: [{ text: 'no audio' }] } }] } });
    await expect(run()).rejects.toThrow('did not confirm an outcome');
  });

  it('writes a valid WAV header', () => {
    const wav = pcmToWav(Buffer.alloc(10), 16000);
    expect(wav.readUInt32LE(4)).toBe(46);
    expect(wav.readUInt32LE(40)).toBe(10);
  });
});
