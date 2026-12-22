import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { confirmCredentialHealth, cooldownCredential, quarantineCredential, selectGatewayCredentialId } from '../db/credentials.js';
import { boundKeyHealth, keyRing } from './fast/keyRing.js';
import { createGeminiEmbedDispatch } from './geminiEmbedAdapter.js';
import { createGeminiSpeakDispatch } from './geminiSpeakAdapter.js';
import { createGeminiStreamDispatch } from './geminiStreamAdapter.js';
import { createGeminiTextDispatch } from './geminiTextAdapter.js';
import { isMappedTool } from './geminiRequestOptions.js';
import { PROVIDER_ERROR_CLASS as ERROR_CLASS } from './providerErrors.js';
import {
  coolingKeyIds, coolingModelCount, isKeyCooling, isModelDemoted, markEmptyModelReply, markStreamFailure, markModelFailed, markRateLimited, orderModels,
} from './providerHealth.js';
import { providerModelFamily, rememberRejectedModel, selectTextModels } from './textModelSelection.js';
import { decodedBase64Bytes } from './requestContract.js';
import { credentialProductForPool } from './sharedPoolProducts.js';
import { modelDecisionRanker } from './modelDecisionRouting.js';
import { routingShadow } from './routingShadow.js';
import { classifyShadowProviderOutcome, shadowRetryReason } from './routingShadowStats.js';
import { inspectStructuredReply } from './structuredOutputShadow.js';
import { documentSizeClass } from './largeDocumentShadow.js';
import { captureRecoveryPair, recoveryPairCurrent } from './modelRecoveryShadow.js';
import { sharedPoolShadow } from './sharedPoolShadow.js';
import { classifyKeyShadowVerdict, keyCapacityShadow } from './keyCapacityShadow.js';
import { fallbackHeadroomShadow } from './fallbackHeadroomShadow.js';
import { dependencyIsolationShadow } from './dependencyIsolationShadow.js';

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

function decisionContextSize(context) {
  // Size is a coarse context-capacity hint, never a difficulty/quality score.
  const length = value => typeof value === 'string' ? value.length : 0;
  let chars = length(context.text) + length(context.systemInstruction);
  for (const turn of context.history ?? []) {
    if (chars > 16_384) return 'long';
    chars += length(turn.text);
  }
  return chars > 16_384 ? 'long' : chars > 2_048 ? 'medium' : 'short';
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
  decisionRanker = config.gatewayDecisionRoutingEnabled ? modelDecisionRanker : null,
  shadow = config.gatewayDecisionShadowEnabled ? routingShadow : null,
  poolShadow = sharedPoolShadow,
  keyShadow = keyCapacityShadow,
  headroom = fallbackHeadroomShadow,
  dependencyShadow = dependencyIsolationShadow,
} = {}) {
  function pick(user, args, fastPathEnabled = fastPathFor(user.email)) {
    if (args.excludeIds?.length > 100) return null;
    if (config.gatewaySharedPoolMode === 'enforce') {
      return selectCredential({ ...args, product: credentialProductForPool(args.product, config.gatewaySharedPoolMode) });
    }
    if (user.product === 'api') return ring.selectCached(args);
    return fastPathEnabled ? ring.select(args) : selectCredential(args);
  }
  function persistKeyHealth(product, credentialId, write, quarantine = false) {
    const operationId = randomUUID();
    const pending = Promise.resolve().then(() => write(operationId));
    ring.blockApi?.(credentialId, pending, { quarantine, confirm: () => confirmCredentialHealth(credentialId, operationId) });
    if (product !== 'api' || config.gatewaySharedPoolMode === 'enforce') return boundKeyHealth(pending);
    void pending.catch(() => {});
  }
  // Acts on the provider error label. Never throws: health upkeep must not fail a request.
  // A 429 cools only the (key, model) pair. The key itself is cooled in the database
  // once it is limited on two or more models, which means the key is out, not the model.
  async function recordKeyHealth(product, credentialId, errorClass, model, { scope, status, serverRetried, rejectionScope } = {}) {
    try {
      if (errorClass === ERROR_CLASS.MODEL_UNSUPPORTED) {
        if (rejectionScope) rememberRejectedModel(model, Date.now(), rejectionScope);
      }
      else if (typeof credentialId !== 'string') return;
      else if (BAD_KEY_CLASSES.has(errorClass)) {
        ring.drop(credentialId);
        await persistKeyHealth(product, credentialId, operationId => quarantineKey(credentialId, errorClass, { operationId }), true);
      } else if (errorClass === ERROR_CLASS.RATE_LIMITED) {
        markRateLimited(credentialId, model, { scope });
        if (coolingModelCount(credentialId) >= KEY_EXHAUSTED_MODELS) {
          await persistKeyHealth(product, credentialId, operationId => cooldownKey(credentialId, undefined, { operationId }));
        }
      } else if (SERVER_FAILURES.has(status) && serverRetried) markModelFailed(model);
    } catch {
      // The lease and the cooldown expire on their own, so a missed write only delays the cleanup.
    }
  }

  function canPrepare({ input, signal }) {
    return !signal?.aborted && !input.tools?.some(name => !isMappedTool(name));
  }

  async function common({ user, profile, input, fastPathEnabled, signal }) {
    if (!canPrepare({ input, signal })) return null;
    const [credentialId, overrides] = await Promise.all([
      pick(user, { product: user.product }, fastPathEnabled),
      getTokenLimitOverrides(),
    ]);
    if (!credentialId || signal?.aborted) return null;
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

  function textRouting({ user, profile, input }) {
    return Promise.all([getAssignedModel(user.product, input.operation), resolveTextModels(profile.providerModels[input.model])]);
  }

  async function textCandidates({ user, profile, input, credentialId, routing, build, fastPathEnabled, signal }) {
    if (signal?.aborted) return null;
    const [assigned, fallbacks] = routing;
    const configured = (assigned ? [assigned, ...fallbacks] : fallbacks).filter(model => providerModelFamily(model) === 'text');
    const context = input.input;
    // Native function declarations and history are provider tools as well.
    // A known incompatible model must not get the first connected-app turn.
    const tools = Boolean(input.tools?.length || context.functionDeclarations?.length ||
      context.history?.some(turn => turn.toolCalls?.length || turn.toolResults?.length));
    const wantsStructured = profile.jsonOnly === true || context.responseFormat === 'json';
    const needsInstructionOrTools = Boolean(context.systemInstruction) || tools;
    const rejectionScope = [profile.kind, Boolean(context.systemInstruction), tools, wantsStructured,
      Boolean(context.images?.length), Boolean(context.files?.length), context.thinkingBudget !== undefined].join('/');
    const weakScope = [user.product, input.operation, rejectionScope].join('/');
    const cohort = { product: user.product, operation: input.operation, kind: profile.kind };
    const shape = [Boolean(context.systemInstruction), tools, wantsStructured,
      Boolean(context.images?.length), Boolean(context.files?.length), context.thinkingBudget !== undefined]
      .reduce((mask, flag, index) => mask | (Number(flag) << index), 0);
    const now = Date.now();
    let models = orderModels(selectTextModels([...new Set(configured)], { needsInstructionOrTools, rejectionScope }).slice(0, 5), now, weakScope);
    if (!models.length) return null;
    if (decisionRanker && models.length > 1) {
      const advisory = models.filter(model => model !== assigned && !isModelDemoted(model, now, weakScope));
      if (advisory.length > 1) {
        // A failed/invalid advisory service cannot stop deterministic routing.
        try {
          const ranked = decisionRanker.rank({ product: user.product, operation: input.operation, kind: profile.kind, shape, contextSize: decisionContextSize(context) }, [...advisory], credentialId);
          // Only reorder the healthy, unpinned slots. The model cannot add or bypass a candidate.
          if (Array.isArray(ranked) && ranked.length === advisory.length && new Set(ranked).size === advisory.length &&
              ranked.every(model => advisory.includes(model))) {
            let index = 0;
            const ordered = models.map(model => advisory.includes(model) ? ranked[index++] : model);
            if (ordered.some((model, i) => model !== models[i])) {
              models = ordered;
              try { decisionRanker.recordAppliedReorder?.(); } catch { /* metrics are advisory */ }
            }
          }
        } catch { /* deterministic fallback remains available */ }
      }
    }

    let modelIndex = 0;
    let tried = new Set();
    let serverRetried = false;
    let emptyRecovered = false;
    const avoid = (model, extra = []) => [...new Set([...extra, ...coolingKeyIds(model)])];
    const approvedPick = async (exclusions) => {
      const id = await pick(user, { product: user.product, ...(exclusions.length && { excludeIds: exclusions }) }, fastPathEnabled);
      return id && !exclusions.includes(id) ? id : null;
    };
    function candidate(model, id, exclusions, attemptKind = 'primary', observedCooling) {
      const result = { ...build(model, id, weakScope), ...(exclusions.length && { credentialExcludeIds: exclusions }) };
      if (!shadow) return result;
      const documentClass = documentSizeClass(context);
      const jsonOptions = { objectOnly: user.product === 'api' };
      const compare = recovery => {
        const eligible = models.filter(model => model !== assigned && !isModelDemoted(model, Date.now(), weakScope));
        return shadow.compare(cohort, { candidates: eligible, actualModel: model, attemptKind, shape, observedCooling, documentClass, recovery });
      };
      const observe = dispatch => async context => {
        const start = performance.now();
        const recovery = attemptKind === 'primary' ? captureRecoveryPair(models, { scope: weakScope, documentClass }) : null;
        let firstTextMs, structuredOutcome, documentTimedOut = false;
        const snapshot = { model, attemptKind, shape };
        let reply;
        try {
          reply = await dispatch({ ...context, observeFirstText(ms) { firstTextMs ??= ms; },
            ...(wantsStructured && profile.kind === 'stream' && { shadowJsonObject: jsonOptions.objectOnly, observeStructuredOutput(value) { structuredOutcome = value; } }),
            ...(documentClass && { observeDocumentTimeout() { documentTimedOut = true; } }),
          });
        } catch (error) {
          try {
            if (documentTimedOut) {
              shadow.observe(cohort, { ...snapshot, documentOutcome: 'timed_out' });
              if (documentClass === 'large_pdf') compare();
            }
          } catch { /* Advisory analytics cannot change an ambiguous dispatch. */ }
          throw error;
        }
        try {
          const outcome = classifyShadowProviderOutcome(reply);
          if (!context.signal?.aborted) {
            if (attemptKind === 'primary') {
              dependencyShadow.provider(reply);
              const verdict = classifyKeyShadowVerdict(reply);
              if (verdict) keyShadow.observe(credentialProductForPool(user.product, config.gatewaySharedPoolMode), verdict);
            }
            if (config.gatewaySharedPoolMode === 'enforce' && attemptKind === 'primary' && outcome === 'ok') {
              poolShadow.dispatch(user.product, performance.now() - start);
            }
            if (wantsStructured && reply?.status === 'SUCCEEDED') {
              if (reply.finishReason === 'MAX_TOKENS') structuredOutcome = 'unverified';
              else if (profile.kind === 'generate') structuredOutcome = inspectStructuredReply(reply.value, jsonOptions);
              else structuredOutcome ??= 'unverified';
            }
            const documentOutcome = documentClass && (documentTimedOut || reply?.providerStatus === 504 ? 'timed_out'
              : outcome === 'ok' ? 'completed' : undefined);
            if (outcome || documentOutcome) shadow.observe(cohort, { ...snapshot, outcome,
              elapsedMs: performance.now() - start, firstTextMs, structuredOutcome, documentOutcome });
            const recoveryOutcome = !wantsStructured ? outcome : structuredOutcome === 'invalid' ? 'other'
              : structuredOutcome === 'valid' ? outcome : undefined;
            if (recoveryPairCurrent(recovery) && (model === recovery.candidate || model === recovery.incumbent) && recoveryOutcome) {
              shadow.observe(cohort, { ...snapshot, session: recovery.session, outcome: recoveryOutcome,
                elapsedMs: performance.now() - start });
            }
            if (wantsStructured || documentClass === 'large_pdf' || recovery) compare(recovery);
          } else if (documentTimedOut) {
            shadow.observe(cohort, { ...snapshot, documentOutcome: 'timed_out' });
            if (documentClass === 'large_pdf') compare();
          }
        } catch { /* Advisory analytics cannot break a real reply. */ }
        return reply;
      };
      if (result.dispatch) result.dispatch = observe(result.dispatch);
      if (result.createDispatch) {
        const factory = result.createDispatch;
        result.createDispatch = sink => observe(factory(sink));
      }
      try { if (!wantsStructured && documentClass !== 'large_pdf' && !captureRecoveryPair(models, { scope: weakScope, documentClass })) compare(); } catch { /* Advisory analytics cannot block preparation. */ }
      return result;
    }
    let initial = null;
    for (; modelIndex < models.length; modelIndex++) {
      const model = models[modelIndex];
      const exclusions = avoid(model);
      const firstId = !exclusions.includes(credentialId) ? credentialId : await approvedPick(exclusions);
      if (signal?.aborted) return null;
      if (firstId) {
        initial = candidate(model, firstId, exclusions);
        tried.add(firstId);
        break;
      }
    }
    if (!initial) return null;
    const retryFinished = result => {
      try { if (shadow && !signal?.aborted) headroom.record(user.product, !result); }
      catch { /* Headroom observations cannot alter the retry decision. */ }
      return result;
    };
    return {
      credentialId: initial.credentialId,
      first: initial,
      retry: async ({ providerStatus, providerErrorClass, providerRateScope, credentialId: failedId, retryReason,
        canReacquireLocalCredential, retrySignal }) => {
        if (signal?.aborted || retrySignal?.aborted) return null;
        const emptyText = retryReason === 'empty_text';
        if (emptyText && models[modelIndex] !== assigned) markEmptyModelReply(models[modelIndex], weakScope);
        if (emptyText && emptyRecovered) return null;
        if (failedId) tried.add(failedId);
        await recordKeyHealth(user.product, failedId, providerErrorClass, models[modelIndex],
          { scope: providerRateScope, status: providerStatus, serverRetried, rejectionScope });
        if (signal?.aborted || retrySignal?.aborted) return null;
        const attemptKind = shadowRetryReason(providerStatus, retryReason);
        const observedCooling = shadow && providerStatus === 429 && failedId ? {
          modelCoolingKeyCount: coolingKeyIds(models[modelIndex]).length,
          keyCoolingModelCount: coolingModelCount(failedId),
        } : undefined;
        let rotate = !emptyText && (providerStatus === undefined || KEY_FAILURES.has(providerStatus));
        if (SERVER_FAILURES.has(providerStatus)) {
          serverRetried = true;
          rotate = true;
        }
        if (retryReason === 'stream_error') rotate = false;
        if (rotate && tried.size < MAX_KEYS_PER_MODEL) {
          const exclusions = avoid(models[modelIndex], [...tried]);
          const nextId = await approvedPick(exclusions);
          if (signal?.aborted || retrySignal?.aborted) return null;
          if (nextId) {
            tried.add(nextId);
            return retryFinished(candidate(models[modelIndex], nextId, exclusions, attemptKind, observedCooling));
          }
        }
        for (modelIndex++; modelIndex < models.length; modelIndex++) {
          const model = models[modelIndex];
          const exclusions = avoid(model);
          const alternateId = await approvedPick(exclusions);
          if (signal?.aborted || retrySignal?.aborted) return null;
          // The ring hides this request's own leased key from normal selection.
          // Only a known model-level failure may reuse it on a different model.
          // The executor releases and takes a fresh lease before sending anything.
          const modelOnly = (emptyText && providerStatus === undefined && providerErrorClass === undefined) ||
            (providerStatus === 400 && providerErrorClass === ERROR_CLASS.MODEL_UNSUPPORTED);
          const nextId = alternateId || (modelOnly && failedId && !exclusions.includes(failedId) &&
            canReacquireLocalCredential?.() === true ? failedId : null);
          if (!nextId) continue;
          tried = new Set([nextId]);
          serverRetried = false;
          if (emptyText) emptyRecovered = true;
          return retryFinished(candidate(model, nextId, exclusions, attemptKind, observedCooling));
        }
        return retryFinished(null);
      },
    };
  }

  function oneCredentialRetry({ user, signal, fastPathEnabled }, firstId, providerModel, dispatch) {
    let attempted = false;
    return async ({ credentialId: failedId, providerStatus, providerErrorClass, providerRateScope, retrySignal }) => {
      if (attempted || signal?.aborted || retrySignal?.aborted) return null;
      if (providerStatus !== undefined && !KEY_FAILURES.has(providerStatus) && !SERVER_FAILURES.has(providerStatus)) return null;
      attempted = true;
      await recordKeyHealth(user.product, failedId, providerErrorClass, providerModel,
        { scope: providerRateScope, status: providerStatus });
      if (signal?.aborted || retrySignal?.aborted) return null;
      const excludeIds = [...new Set([firstId, failedId, ...coolingKeyIds(providerModel)].filter(Boolean))];
      const nextId = await pick(user, { product: user.product, excludeIds }, fastPathEnabled);
      return nextId && !excludeIds.includes(nextId) && !signal?.aborted && !retrySignal?.aborted
        ? { credentialId: nextId, dispatch, credentialExcludeIds: excludeIds } : null;
    };
  }

  return {
    async prepare(context) {
      if (!canPrepare(context)) return null;
      const [base, routing] = await Promise.all([common(context), textRouting(context)]);
      if (!base) return null;
      const { profile, input, user, fastPathEnabled, signal } = context;
      const candidates = await textCandidates({ user, profile, input, credentialId: base.credentialId,
        routing, fastPathEnabled, signal,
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
        ...(candidates.first.credentialExcludeIds && { credentialExcludeIds: candidates.first.credentialExcludeIds }),
        retry: candidates.retry,
      };
    },

    async prepareEmbed(context) {
      if (!canPrepare(context)) return null;
      const { profile, input } = context;
      const [base, assigned] = await Promise.all([common(context), getAssignedModel(context.user.product, input.operation)]);
      if (!base || context.signal?.aborted) return null;
      const providerModel = providerModelFamily(assigned) === 'embed' ? assigned : profile.providerModels[input.model];
      const dispatch = createGeminiEmbedDispatch({ providerModel, texts: input.input.texts,
        dimensions: profile.embed.dimensions, maxResponseBytes: profile.maxResponseBytes,
        useCachedCredential: context.user.product === 'api', log: providerLog });
      return { ...base, dispatch, retry: oneCredentialRetry(context, base.credentialId, providerModel, dispatch) };
    },

    async prepareSpeak(context) {
      if (!canPrepare(context)) return null;
      const { profile, input } = context;
      const [base, assigned] = await Promise.all([common(context), getAssignedModel(context.user.product, input.operation)]);
      if (!base || context.signal?.aborted) return null;
      const providerModel = providerModelFamily(assigned) === 'speak' ? assigned : profile.providerModels[input.model];
      const dispatch = createGeminiSpeakDispatch({ providerModel, text: input.input.text, maxResponseBytes: profile.maxResponseBytes });
      return { ...base, dispatch, retry: oneCredentialRetry(context, base.credentialId, providerModel, dispatch) };
    },

    async prepareStream(context) {
      if (!canPrepare(context)) return null;
      const [base, routing] = await Promise.all([common(context), textRouting(context)]);
      if (!base) return null;
      const { profile, input, user, fastPathEnabled, signal } = context;
      const { maxEvents, maxEventBytes, maxStreamBytes, drainTimeoutMs, maxUpstreamBytes, maxLineBytes } = profile.stream;
      const candidates = await textCandidates({ user, profile, input, credentialId: base.credentialId,
        routing, fastPathEnabled, signal,
        build: (providerModel, credentialId, scope) => ({ credentialId, createDispatch: createGeminiStreamDispatch({
          onStreamFailure: input.operation === 'flow_chat' ? () => markStreamFailure(providerModel, scope) : undefined,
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
        ...(candidates.first.credentialExcludeIds && { credentialExcludeIds: candidates.first.credentialExcludeIds }),
        retry: candidates.retry,
      };
    },
  };
}
