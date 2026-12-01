import { selectGatewayCredentialId } from '../db/credentials.js';
import { createGeminiEmbedDispatch } from './geminiEmbedAdapter.js';
import { createGeminiStreamDispatch } from './geminiStreamAdapter.js';
import { createGeminiTextDispatch } from './geminiTextAdapter.js';
import { isMappedTool } from './geminiRequestOptions.js';
import { decodedBase64Bytes } from './requestContract.js';

const IMAGE_TOKENS = 2048;
const MIN_FILE_TOKENS = 2048;

/**
 * Token estimate used for quota admission. It is deliberately high:
 *   input  = ceil(UTF-8 bytes / 3). Real text is about 4 bytes per token, so
 *            this over-counts, and non-Latin text stays covered.
 *            Text, system instruction and every history turn count the same way.
 *   images = 2048 tokens each, flat (providers charge a few hundred to about
 *            1100 per image; this is about twice that).
 *   files  = text/plain: ceil(decoded bytes / 3), like text. PDF: ceil(decoded
 *            bytes / 64), at least 2048 (a PDF page is about 258 tokens and
 *            rarely under 16 KiB, so this over-counts).
 *   output = the profile's maxOutputTokens (the client cannot ask for more).
 * Embeddings have no output tokens. Observed provider usage is stored later;
 * this number only decides whether a request fits the window.
 */
export function estimateTokens(profile, input) {
  const texts = Object.hasOwn(input, 'texts') ? [...input.texts] : [input.text];
  if (input.systemInstruction) texts.push(input.systemInstruction);
  for (const turn of input.history ?? []) texts.push(turn.text);
  const bytes = texts.reduce((sum, text) => sum + Buffer.byteLength(text, 'utf8'), 0);
  const output = profile.kind === 'embed' ? 0 : profile.maxOutputTokens;
  const images = (input.images?.length ?? 0) * IMAGE_TOKENS;
  let files = 0;
  for (const file of input.files ?? []) {
    const size = decodedBase64Bytes(file.data);
    files += file.mimeType === 'application/pdf' ? Math.max(MIN_FILE_TOKENS, Math.ceil(size / 64)) : Math.ceil(size / 3);
  }
  return Math.max(1, Math.ceil(bytes / 3) + images + files + output);
}

// Extended contract fields (everything but `text`) plus the named tools.
function requestExtras(input) {
  const { text, ...extras } = input.input;
  return { ...extras, tools: input.tools ?? [] };
}

/**
 * Builds the prepare callbacks for the gateway routes. Preparation does no
 * provider I/O. It picks a credential ID only (the executor takes the lease).
 * Policy approves named tools. The adapters map each allowlisted name to the
 * provider tool config on the server; a name with no mapping is not prepared (503).
 */
export function createGatewayWiring({
  selectCredential = selectGatewayCredentialId,
  // Maps a text alias's default provider model to the model to call. Identity by default.
  resolveTextModel = async defaultModel => defaultModel,
  resolveTextModels = async defaultModel => [await resolveTextModel(defaultModel)],
} = {}) {
  async function common({ user, profile, input }) {
    if (input.tools?.some(name => !isMappedTool(name))) return null;
    const credentialId = await selectCredential({ product: user.product });
    if (!credentialId) return null;
    return {
      credentialId,
      reservation: {
        limits: { ...profile.limits },
        units: { requests: 1, tokens: estimateTokens(profile, input.input), concurrent: 1 },
        quotaTtlSeconds: profile.quotaTtlSeconds,
        leaseTtlSeconds: profile.leaseTtlSeconds,
      },
      maxProviderMs: profile.maxProviderMs,
    };
  }

  async function textCandidates({ user, profile, input, credentialId, build }) {
    const configured = await resolveTextModels(profile.providerModels[input.model]);
    const models = [...new Set(configured)].slice(0, 5);
    if (!models.length) return null;
    let modelIndex = 0;
    let tried = new Set([credentialId]);
    return {
      first: build(models[0], credentialId),
      retry: async ({ providerStatus }) => {
        let nextId = null;
        // Invalid or unavailable models are not repaired by rotating keys.
        // Try another key only for credential or quota failures.
        if ([401, 403, 429].includes(providerStatus) && tried.size < 3) {
          nextId = await selectCredential({ product: user.product, excludeIds: [...tried] });
          if (tried.has(nextId)) nextId = null;
        }
        if (!nextId) {
          modelIndex++;
          if (modelIndex >= models.length) return null;
          tried = new Set();
          nextId = await selectCredential({ product: user.product });
          if (!nextId) return null;
        }
        tried.add(nextId);
        return build(models[modelIndex], nextId);
      },
    };
  }

  return {
    async prepare(context) {
      const base = await common(context);
      if (!base) return null;
      const { profile, input, user } = context;
      const candidates = await textCandidates({ user, profile, input, credentialId: base.credentialId,
        build: (providerModel, credentialId) => ({ credentialId, dispatch: createGeminiTextDispatch({
          providerModel,
          text: input.input.text,
          maxOutputTokens: profile.maxOutputTokens,
          maxResponseBytes: profile.maxResponseBytes,
          request: requestExtras(input),
        }) }),
      });
      if (!candidates) return null;
      return {
        ...base,
        dispatch: candidates.first.dispatch,
        retry: candidates.retry,
      };
    },

    async prepareEmbed(context) {
      const base = await common(context);
      if (!base) return null;
      const { profile, input } = context;
      return {
        ...base,
        dispatch: createGeminiEmbedDispatch({
          providerModel: profile.providerModels[input.model],
          texts: input.input.texts,
          dimensions: profile.embed.dimensions,
          maxResponseBytes: profile.maxResponseBytes,
        }),
      };
    },

    async prepareStream(context) {
      const base = await common(context);
      if (!base) return null;
      const { profile, input, user } = context;
      const { maxEvents, maxEventBytes, maxStreamBytes, drainTimeoutMs, maxUpstreamBytes, maxLineBytes } = profile.stream;
      const candidates = await textCandidates({ user, profile, input, credentialId: base.credentialId,
        build: (providerModel, credentialId) => ({ credentialId, createDispatch: createGeminiStreamDispatch({
          providerModel,
          text: input.input.text,
          maxOutputTokens: profile.maxOutputTokens,
          maxUpstreamBytes,
          maxLineBytes,
          request: requestExtras(input),
        }) }),
      });
      if (!candidates) return null;
      return {
        ...base,
        limits: { maxEvents, maxEventBytes, maxStreamBytes, drainTimeoutMs },
        createDispatch: candidates.first.createDispatch,
        retry: candidates.retry,
      };
    },
  };
}
