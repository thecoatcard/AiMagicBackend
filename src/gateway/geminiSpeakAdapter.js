import { getActiveCredentialMaterial } from '../db/credentials.js';
import { generateContent } from '../services/gemini.js';
import { classifyProviderError, isConnectPhaseError, rateLimitScope } from './providerErrors.js';

const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_OBSERVED_TOKEN_COUNT = 2_147_483_647;
const DEFAULT_RATE = 24000;
const VOICE = 'Kore';
const STYLE = 'Say in a natural, warm, conversational tone: ';
const RETRYABLE_PROVIDER_STATUS = new Set([400, 401, 403, 404, 429, 500, 502, 503, 504]);

function observedUsage(metadata) {
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const usage = {};
  for (const [field, name] of [['promptTokenCount', 'inputTokens'], ['candidatesTokenCount', 'outputTokens'], ['totalTokenCount', 'totalTokens']]) {
    const count = metadata[field];
    if (Number.isInteger(count) && count >= 0 && count <= MAX_OBSERVED_TOKEN_COUNT) usage[name] = count;
  }
  return Object.keys(usage).length > 0 ? { source: 'observed', ...usage } : null;
}

/** Wraps 16-bit mono PCM in a WAV container so every client can play it as is. */
export function pcmToWav(pcm, sampleRate) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function readAudio(data) {
  const candidate = Array.isArray(data?.candidates) ? data.candidates[0] : null;
  const parts = candidate?.content?.parts;
  if (!Array.isArray(parts)) return null;
  let sampleRate;
  const samples = [];
  for (const part of parts) {
    if (part?.thought === true || part?.inlineData == null) continue;
    const { mimeType: mime, data: encoded } = part.inlineData;
    if (typeof mime !== 'string' || !/^audio\/(?:l16|pcm)(?:\s*;|$)/i.test(mime.trim()) ||
        typeof encoded !== 'string' || samples.length >= 64) return null;
    // WAV is advertised as 16-bit mono PCM. Do not silently relabel stereo,
    // a different codec, or ambiguous duplicate MIME declarations as mono.
    const params = new Map();
    for (const field of mime.split(';').slice(1)) {
      const match = /^(rate|channels|codec)\s*=\s*([a-z0-9]+)$/i.exec(field.trim());
      if (!match) return null;
      const key = match[1].toLowerCase(), value = match[2].toLowerCase();
      if (params.has(key)) return null;
      params.set(key,value);
    }
    if ((params.has('channels') && params.get('channels') !== '1') ||
        (params.has('codec') && params.get('codec') !== 'pcm') ||
        (params.has('rate') && !/^\d{4,6}$/.test(params.get('rate')))) return null;
    const rate = params.has('rate') ? Number(params.get('rate')) : DEFAULT_RATE;
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null;
    const pcm = Buffer.from(encoded, 'base64');
    const canonical = pcm.toString('base64');
    if (encoded !== canonical && encoded !== canonical.replace(/=+$/, '')) return null;
    if (pcm.length < 2 || pcm.length % 2 !== 0 || !Number.isInteger(rate) || rate < 8000 || rate > 48000 ||
        (sampleRate !== undefined && sampleRate !== rate)) return null;
    sampleRate = rate;
    samples.push(pcm);
  }
  if (samples.length === 0) return null;
  const pcm = samples.length === 1 ? samples[0] : Buffer.concat(samples);
  return { audio: pcmToWav(pcm, sampleRate).toString('base64'), mimeType: 'audio/wav', sampleRate };
}

/** Creates one provider dispatch that turns the text into a WAV clip. */
export function createGeminiSpeakDispatch({ providerModel, text, maxResponseBytes }) {
  if (typeof providerModel !== 'string' || !MODEL_ID.test(providerModel)) {
    throw new TypeError('providerModel must be a Gemini model identifier');
  }
  if (typeof text !== 'string' || text.trim().length === 0) throw new TypeError('text is required');
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1 || maxResponseBytes > MAX_RESPONSE_BYTES) {
    throw new TypeError('maxResponseBytes must be between 1 byte and 16 MiB');
  }
  const providerOptions = {
    responseModalities: ['AUDIO'],
    speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: VOICE } } },
  };

  return async context => {
    let validContext = false;
    let providerRequestSent = false;
    try {
      const { credentialId, credentialLease, signal } = context;
      if (typeof credentialId !== 'string' || !UUID.test(credentialId) || !(signal instanceof AbortSignal)) {
        throw new Error('Invalid dispatch context');
      }
      validContext = true;
      context.beginProviderPreparation?.();
      signal.throwIfAborted();
      const key = context.credentialKey !== undefined
        ? context.credentialKey
        : credentialLease
          ? await getActiveCredentialMaterial(credentialId, { lease: credentialLease })
          : await getActiveCredentialMaterial(credentialId);
      signal.throwIfAborted();
      if (key === null) {
        console.warn('[gateway] speak failed: credential_not_active', { requestId: context.requestId, model: providerModel });
        return { status: 'FAILED', usage: null, retryable: true };
      }
      if (typeof key !== 'string' || key.length === 0) throw new Error('Credential unavailable');

      context.markProviderDispatched?.();
      providerRequestSent = true;
      const result = await generateContent(key, providerModel, STYLE + text, providerOptions, undefined, { signal, maxResponseBytes });
      signal.throwIfAborted();
      const { status, data, parseError } = result;
      if (!Number.isInteger(status) || status < 100 || status > 599) throw new Error('Missing HTTP result');
      const usage = parseError ? null : observedUsage(data?.usageMetadata);
      if (status < 200 || status >= 300) {
        console.warn(`[gateway] speak failed: provider_status:${status}`, { requestId: context.requestId, model: providerModel });
        return {
          status: 'FAILED', usage, retryable: RETRYABLE_PROVIDER_STATUS.has(status), providerStatus: status,
          providerErrorClass: classifyProviderError(status, parseError ? null : data),
          ...(status === 429 && { providerRateScope: rateLimitScope(parseError ? null : data) }),
        };
      }
      const finishReason = data?.candidates?.[0]?.finishReason;
      if (!parseError && typeof finishReason === 'string' &&
          !['', 'STOP', 'FINISH_REASON_UNSPECIFIED'].includes(finishReason)) return { status: 'FAILED', usage };
      const value = parseError ? null : readAudio(data);
      if (value === null) throw new Error('Invalid Gemini audio response');
      return { status: 'SUCCEEDED', value, usage };
    } catch (error) {
      if ((validContext && !providerRequestSent) || isConnectPhaseError(error)) {
        console.warn('[gateway] speak failed: before_provider_response', { requestId: context?.requestId, model: providerModel });
        return { status: 'FAILED', usage: null, retryable: true };
      }
      throw new Error('Gemini speak dispatch did not confirm an outcome');
    }
  };
}
