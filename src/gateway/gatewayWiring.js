import { config } from '../config.js';
import { cooldownCredential, quarantineCredential, selectGatewayCredentialId } from '../db/credentials.js';
import { keyRing } from './fast/keyRing.js';
import { createGeminiEmbedDispatch } from './geminiEmbedAdapter.js';
import { createGeminiSpeakDispatch } from './geminiSpeakAdapter.js';
import { createGeminiStreamDispatch } from './geminiStreamAdapter.js';
import { createGeminiTextDispatch } from './geminiTextAdapter.js';
import { isMappedTool } from './geminiRequestOptions.js';
import { PROVIDER_ERROR_CLASS as ERROR_CLASS } from './providerErrors.js';
import {
  coolingKeyIds, coolingModelCount, isKeyCooling, markModelFailed, markRateLimited, orderModels,
} from './providerHealth.js';
import { rememberRejectedModel, selectTextModels } from './textModelSelection.js';
import { decodedBase64Bytes } from './requestContract.js';
import { credentialProductForPool } from './sharedPoolProducts.js';

// Per model: up to 5 keys, because keys the provider rejects leave rotation.
const MAX_KEYS_PER_MODEL = 5;
// A key limited on this many models is out for all of them, so it leaves rotation for a while.
const KEY_EXHAUSTED_MODELS = 2;
const KEY_FAILURES = new Set([401, 403, 429]);
const SERVER_FAILURES = new Set([500, 502, 503, 504]);
const BAD_KEY_CLASSES = new Set([ERROR_CLASS.KEY_LEAKED, ERROR_CLASS.KEY_PERMISSION, ERROR_CLASS.KEY_INVALID]);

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
 *   output = profile cap or reservation estimate for provider-managed output.
 * Embeddings have no output tokens. Observed provider usage is stored later;
 * this number only decides whether a request fits the window.
 */
export function estimateTokens(profile, input) {
  const texts = Object.hasOwn(input, 'texts') ? [...input.texts] : [input.text];
  if (input.systemInstruction) texts.push(input.systemInstruction);
  for (const turn of input.history ?? []) texts.push(turn.text);
  // Tool schemas, calls and results are sent to the provider too. Absent fields add nothing.
  for (const declaration of input.functionDeclarations ?? []) texts.push(JSON.stringify(declaration));
  for (const turn of input.history ?? []) {
    if (turn.toolCalls) texts.push(JSON.stringify(turn.toolCalls));
    if (turn.toolResults) texts.push(JSON.stringify(turn.toolResults));
  }
  const bytes = texts.reduce((sum, text) => sum + Buffer.byteLength(text, 'utf8'), 0);
  const output = profile.kind === 'embed' ? 0 : (profile.maxOutputTokens ?? profile.outputReservationTokens);
  const images = (input.images?.length ?? 0) * IMAGE_TOKENS;
  let files = 0;
  for (const file of input.files ?? []) {
    const size = decodedBase64Bytes(file.data);
    files += file.mimeType === 'application/pdf' ? Math.max(MIN_FILE_TOKENS, Math.ceil(size / 64)) : Math.ceil(size / 3);
  }
  return Math.max(1, Math.ceil(bytes / 3) + images + files + output);
}

// Extended contract fields (everything but `text`) plus the named tools.
function requestExtras(input, profile) {
  const { text, ...extras } = input.input;
  // A JSON-only profile (flow_control) always asks the provider for JSON, whatever the client sent.
  return { ...extras, ...(profile?.jsonOnly === true && { responseFormat: 'json' }), tools: input.tools ?? [] };
}

/**
 * Builds the prepare callbacks for the gateway routes. Preparation does no
 * provider I/O. It picks a credential ID only (the executor takes the lease).
 * Policy approves named tools. The adapters map each allowlisted name to the
 * provider tool config on the server; a name with no mapping is not prepared (503).
 */
export function createGatewayWiring({
  selectCredential = selectGatewayCredentialId,
  getAssignedModel = async () => null,
  // Maps a text alias's default provider model to the model to call. Identity by default.
  resolveTextModel = async defaultModel => defaultModel,
  resolveTextModels = async defaultModel => [await resolveTextModel(defaultModel)],
  quarantineKey = quarantineCredential,
  cooldownKey = cooldownCredential,
  // Outside shared-pool enforcement, fast-path requests pick from the in-process ring.
  fastPathFor = config.fastPathFor ?? (() => false),
  ring = keyRing,
  // Async function returning per-product token limit overrides, e.g. () => ({ web: 500000 }).
  // Called on every prepare to read live system config. Returns null/{} for no overrides.
  getTokenLimitOverrides = async () => ({}),
  providerLog,
} = {}) {
  function pick(user, args, fastPathEnabled = fastPathFor(user.email)) {
    if (config.gatewaySharedPoolMode === 'enforce') {
      return selectCredential({ ...args, product: credentialProductForPool(args.product, config.gatewaySharedPoolMode) });
    }
    if (user.product === 'api') return ring.selectCached(args);
    return fastPathEnabled ? ring.select(args) : selectCredential(args);
  }
  function persistKeyHealth(product, credentialId, write) {
    if (product !== 'api' || config.gatewaySharedPoolMode === 'enforce') return write();
    ring.blockApi(credentialId, Promise.resolve().then(write));
  }
  // Acts on the provider error label. Never throws: health upkeep must not fail a request.
  // A 429 cools only the (key, model) pair. The key itself is cooled in the database
  // once it is limited on two or more models, which means the key is out, not the model.
  async function recordKeyHealth(product, credentialId, errorClass, model, { scope, status, serverRetried } = {}) {
    try {
      if (errorClass === ERROR_CLASS.MODEL_UNSUPPORTED) rememberRejectedModel(model);
      else if (typeof credentialId !== 'string') return;
      else if (BAD_KEY_CLASSES.has(errorClass)) {
        ring.drop(credentialId);
        await persistKeyHealth(product, credentialId, () => quarantineKey(credentialId, errorClass));
      } else if (errorClass === ERROR_CLASS.RATE_LIMITED) {
        markRateLimited(credentialId, model, { scope });
        if (coolingModelCount(credentialId) >= KEY_EXHAUSTED_MODELS) {
          await persistKeyHealth(product, credentialId, () => cooldownKey(credentialId));
        }
      } else if (SERVER_FAILURES.has(status) && serverRetried) markModelFailed(model);
    } catch {
      // The lease and the cooldown expire on their own, so a missed write only delays the cleanup.
    }
  }

  async function common({ user, profile, input, fastPathEnabled }) {
    if (input.tools?.some(name => !isMappedTool(name))) return null;
    const credentialId = await pick(user, { product: user.product }, fastPathEnabled);
    if (!credentialId) return null;
    const overrides = await getTokenLimitOverrides();
    const tokenLimit = overrides?.[user.product] ?? profile.limits.tokens;
    return {
      credentialId,
      reservation: {
        limits: { ...profile.limits, tokens: tokenLimit },
        units: { requests: 1, tokens: estimateTokens(profile, input.input), concurrent: 1 },
        quotaTtlSeconds: profile.quotaTtlSeconds,
        leaseTtlSeconds: profile.leaseTtlSeconds,
      },
      maxProviderMs: profile.maxProviderMs,
    };
  }

  async function textCandidates({ user, profile, input, credentialId, build, fastPathEnabled }) {
    const [assigned, fallbacks] = await Promise.all([
      getAssignedModel(user.product, input.operation), resolveTextModels(profile.providerModels[input.model]),
    ]);
    const configured = assigned ? [assigned, ...fallbacks] : fallbacks;
    const needsInstructionOrTools = Boolean(input.input.systemInstruction) || (input.tools?.length ?? 0) > 0;
    // Keep the configured order. A model moves back only while it is failing (see providerHealth.js).
    const models = orderModels(selectTextModels([...new Set(configured)], { needsInstructionOrTools }).slice(0, 5));
    if (!models.length) return null;
    // The key picked before the model was known may be cooling for this model. Pick another then.
    let firstId = credentialId;
    if (isKeyCooling(firstId, models[0])) {
      const other = await pick(user, { product: user.product, excludeIds: [firstId, ...coolingKeyIds(models[0])] }, fastPathEnabled);
      if (other) firstId = other;
    }
    let modelIndex = 0;
    let tried = new Set([firstId]);
    let serverRetried = false;
    return {
      credentialId: firstId,
      first: build(models[0], firstId),
      retry: async ({ providerStatus, providerErrorClass, providerRateScope, credentialId: failedId }) => {
        await recordKeyHealth(user.product, failedId, providerErrorClass, models[modelIndex],
          { scope: providerRateScope, status: providerStatus, serverRetried });
        let nextId = null;
        // Invalid or unavailable models are not repaired by rotating keys. For a 5xx,
        // try the remaining available credentials in the shared pool before failing
        // over to another model. A bad request (400, 404) goes straight to that model.
        let rotateKey = providerStatus === undefined || KEY_FAILURES.has(providerStatus);
        if (SERVER_FAILURES.has(providerStatus)) {
          serverRetried = true;
          rotateKey = true;
        }
        if (rotateKey && tried.size < MAX_KEYS_PER_MODEL) {
          nextId = await pick(user, { product: user.product, excludeIds: [...new Set([...tried, ...coolingKeyIds(models[modelIndex])])] }, fastPathEnabled);
          if (tried.has(nextId)) nextId = null;
        }
        if (!nextId) {
          modelIndex++;
          if (modelIndex >= models.length) return null;
          tried = new Set();
          serverRetried = false;
          const cooling = coolingKeyIds(models[modelIndex]);
          nextId = await pick(user, { product: user.product, ...(cooling.length && { excludeIds: cooling }) }, fastPathEnabled);
          nextId ??= cooling.length ? await pick(user, { product: user.product }, fastPathEnabled) : null;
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
      const { profile, input, user, fastPathEnabled } = context;
      const candidates = await textCandidates({ user, profile, input, credentialId: base.credentialId,
        fastPathEnabled,
        build: (providerModel, credentialId) => ({ credentialId, dispatch: createGeminiTextDispatch({
          providerModel,
          text: input.input.text,
          maxOutputTokens: profile.maxOutputTokens,
          maxResponseBytes: profile.maxResponseBytes,
          request: requestExtras(input, profile),
          useCachedCredential: user.product === 'api',
          log: providerLog,
        }) }),
      });
      if (!candidates) return null;
      return {
        ...base,
        credentialId: candidates.credentialId,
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
          providerModel: await getAssignedModel(context.user.product, input.operation) ?? profile.providerModels[input.model],
          texts: input.input.texts,
          dimensions: profile.embed.dimensions,
          maxResponseBytes: profile.maxResponseBytes,
          useCachedCredential: context.user.product === 'api',
          log: providerLog,
        }),
      };
    },

    async prepareSpeak(context) {
      const base = await common(context);
      if (!base) return null;
      const { profile, input } = context;
      return {
        ...base,
        dispatch: createGeminiSpeakDispatch({
          providerModel: profile.providerModels[input.model],
          text: input.input.text,
          maxResponseBytes: profile.maxResponseBytes,
        }),
      };
    },

    async prepareStream(context) {
      const base = await common(context);
      if (!base) return null;
      const { profile, input, user, fastPathEnabled } = context;
      const { maxEvents, maxEventBytes, maxStreamBytes, drainTimeoutMs, maxUpstreamBytes, maxLineBytes } = profile.stream;
      const candidates = await textCandidates({ user, profile, input, credentialId: base.credentialId,
        fastPathEnabled,
        build: (providerModel, credentialId) => ({ credentialId, createDispatch: createGeminiStreamDispatch({
          providerModel,
          text: input.input.text,
          maxOutputTokens: profile.maxOutputTokens,
          maxUpstreamBytes,
          maxLineBytes,
          request: requestExtras(input, profile),
          useCachedCredential: user.product === 'api',
          log: providerLog,
        }) }),
      });
      if (!candidates) return null;
      return {
        ...base,
        credentialId: candidates.credentialId,
        limits: { maxEvents, maxEventBytes, maxStreamBytes, drainTimeoutMs },
        createDispatch: candidates.first.createDispatch,
        retry: candidates.retry,
      };
    },
  };
}
