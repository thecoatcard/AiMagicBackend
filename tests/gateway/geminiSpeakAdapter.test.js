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

  it('assembles all compatible audio chunks in order', async () => {
    stores.generate.mockResolvedValue({ status: 200, data: { candidates: [{ finishReason: 'STOP',
      content: { parts: [
        { inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AQI=' } },
        { inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: 'AwQ=' } },
      ] },
    }] } });
    const result = await run();
    expect(Buffer.from(result.value.audio, 'base64').subarray(44)).toEqual(Buffer.from([1, 2, 3, 4]));
  });

  it('does not return only the start of a clip with incompatible chunk rates', async () => {
    stores.generate.mockResolvedValue({ status: 200, data: { candidates: [{ content: { parts: [
      { inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AQI=' } },
      { inlineData: { mimeType: 'audio/pcm;rate=16000', data: 'AwQ=' } },
    ] } }] } });
    await expect(run()).rejects.toThrow('did not confirm an outcome');
  });

  it('rejects MIME prefixes that are not the supported PCM codec', async () => {
    stores.generate.mockResolvedValue({ status: 200, data: { candidates: [{ content: { parts: [
      { inlineData: { mimeType: 'audio/pcm-extra;rate=24000', data: 'AQI=' } },
    ] } }] } });
    await expect(run()).rejects.toThrow('did not confirm an outcome');
  });

  it.each(['audio/pcm;rate=unknown', 'audio/pcm;rate=24000hz', 'audio/pcm;rate=24000;rate=16000'])
    ('rejects a malformed explicit sample rate (%s)', async mimeType => {
      stores.generate.mockResolvedValue({ status: 200, data: { candidates: [{ content: { parts: [
        { inlineData: { mimeType, data: 'AQI=' } },
      ] } }] } });
      await expect(run()).rejects.toThrow('did not confirm an outcome');
    });

  it.each(['audio/pcm;channels=2', 'audio/pcm;codec=mp3', 'audio/pcm;channels=1;channels=2', 'audio/pcm;codec=pcm;codec=aac', 'audio/pcm;bits=8'])('rejects unsupported PCM metadata (%s)', async mimeType => {
    stores.generate.mockResolvedValue({status:200,data:{candidates:[{content:{parts:[{inlineData:{mimeType,data:'AQIDBA=='}}]}}]}});
    await expect(run()).rejects.toThrow('did not confirm an outcome');
  });
  it('accepts explicit mono PCM parameters case-insensitively',async()=>{
    stores.generate.mockResolvedValue({status:200,data:{candidates:[{content:{parts:[{inlineData:{mimeType:'audio/L16; CHANNELS=1; CODEC=PCM; RATE=24000',data:'AQI='}}]}}]}});
    await expect(run()).resolves.toMatchObject({status:'SUCCEEDED',value:{sampleRate:24000}});
  });

  it('does not play the decodable prefix of corrupted PCM text', async () => {
    stores.generate.mockResolvedValue({ status: 200, data: { candidates: [{ content: { parts: [
      { inlineData: { mimeType: 'audio/pcm', data: 'AQI=invalid' } },
    ] } }] } });
    await expect(run()).rejects.toThrow('did not confirm an outcome');
  });

  it('rejects an incomplete 16-bit sample instead of producing a malformed WAV', async () => {
    stores.generate.mockResolvedValue({ status: 200, data: { candidates: [{ content: { parts: [
      { inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AQID' } },
    ] } }] } });
    await expect(run()).rejects.toThrow('did not confirm an outcome');
  });

  it.each(['MAX_TOKENS', 'SAFETY'])('does not return partial audio after %s', async finishReason => {
    stores.generate.mockResolvedValue({ status: 200, data: { candidates: [{ finishReason, content: { parts: [
      { inlineData: { mimeType: 'audio/pcm', data: 'AQI=' } },
    ] } }], usageMetadata: { totalTokenCount: 2 } } });
    await expect(run()).resolves.toEqual({ status: 'FAILED', usage: { source: 'observed', totalTokens: 2 } });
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
