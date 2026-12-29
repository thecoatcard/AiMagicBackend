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
  coolingKeyIds, coolingModelCount, isKeyCooling, isModelDemoted, markEmptyModelReply, markStreamFailure, markSlowFirstOutput, markModelFailed, markRateLimited, orderModels,
} from './providerHealth.js';
import { providerModelFamily, rememberRejectedModel, selectTextModels, isRecentlyRejectedModel, modelAcceptsInstructionsAndTools } from './textModelSelection.js';
import { decodedBase64Bytes } from './requestContract.js';
import { credentialProductForPool } from './sharedPoolProducts.js';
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
const MAX_BASELINE_MODELS = 5;
const MAX_IMPORTED_MODELS = 3;
const IMPORT_ROTATION_MS = 5 * 60_000;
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
  getOwnerTextRouting = async (product, operation) => ({ assigned: await getAssignedModel(product, operation), imported: [] }),
  resolveTextRouting = async defaultModel => ({ fallbacks: await resolveTextModels(defaultModel), disabled: [], confirmed:false }),
  quarantineKey = quarantineCredential,
  cooldownKey = cooldownCredential,
  // Outside shared-pool enforcement, fast-path requests pick from the in-process ring.
  fastPathFor = config.fastPathFor ?? (() => false),
  ring = keyRing,
  // Async function returning per-product token limit overrides, e.g. () => ({ web: 500000 }).
  // Called on every prepare to read live system config. Returns null/{} for no overrides.
  getTokenLimitOverrides = async () => ({}),
  providerLog,
  decisionRanker = null,
  isDecisionEnabled = async () => false,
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
    const tokenLimit = user.product === "flow_android" ? profile.limits.tokens : (overrides?.[user.product] ?? profile.limits.tokens);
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
    return Promise.all([getOwnerTextRouting(user.product, input.operation, profile.kind), resolveTextRouting(profile.providerModels[input.model])]);
  }

  async function decisionAllowed() {
    try { return Boolean(decisionRanker) && decisionRanker.available?.() !== false && await isDecisionEnabled() === true; } catch { return false; }
  }

  async function textCandidates({ user, profile, input, credentialId, routing, estimatedInputTokens, decisionStart, build, fastPathEnabled, signal }) {
    if (signal?.aborted) return null;
    const [owner, configSnapshot] = routing;
    const assigned = owner?.assigned ?? null;
    const fallbacks = Array.isArray(configSnapshot?.fallbacks) ? configSnapshot.fallbacks : [];
    const disabled = new Set(Array.isArray(configSnapshot?.disabled) ? configSnapshot.disabled : []);
    const limitsFit = model => {
      const bounds = owner?.importedLimits?.[model];
      return (!bounds?.input || estimatedInputTokens <= bounds.input) &&
        (!bounds?.output || profile.maxOutputTokens == null || profile.maxOutputTokens <= bounds.output);
    };
    const configured = (assigned ? [assigned, ...fallbacks] : fallbacks).filter(model => providerModelFamily(model) === 'text' && !disabled.has(model) && limitsFit(model));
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
    const configuredBaseline = orderModels(selectTextModels([...new Set(configured)], { needsInstructionOrTools, rejectionScope }).slice(0, MAX_BASELINE_MODELS), now, weakScope);
    let baseline = [...configuredBaseline];
    let models = [...baseline];
    let decisionActive = decisionStart === true && await decisionAllowed();
    if (signal?.aborted) return null;
    const importedRecovery = new Set();
    if (configSnapshot?.confirmed === true && Array.isArray(configSnapshot.disabled) && Array.isArray(owner?.imported)) {
      const eligible = [...new Set(owner.imported)].filter(model => providerModelFamily(model) === 'text' && limitsFit(model) &&
        !baseline.includes(model) && model !== assigned && !disabled.has(model) &&
        (!needsInstructionOrTools || modelAcceptsInstructionsAndTools(model)) &&
        !isRecentlyRejectedModel(model, now, rejectionScope) && !isModelDemoted(model, now, weakScope)).sort();
      // Rotate after filtering: every healthy imported alternative may enter a bounded
      // shortlist; no additional retries or provider decision call per individual model.
      const offset = eligible.length > MAX_IMPORTED_MODELS ? (Math.floor(now / IMPORT_ROTATION_MS) * MAX_IMPORTED_MODELS) % eligible.length : 0;
      for (let i = 0; i < Math.min(MAX_IMPORTED_MODELS, eligible.length); i++) importedRecovery.add(eligible[(offset + i) % eligible.length]);
      baseline = orderModels([...configuredBaseline, ...importedRecovery], now, weakScope);
      models = [...baseline];
    }
    if (!models.length) return null;
    let appliedReorder = false;
    if (decisionActive && models.length > 1) {
      const advisory = models.filter(model => model !== assigned && !isModelDemoted(model, now, weakScope));
      if (advisory.length > 1) {
        // A failed/invalid advisory service cannot stop deterministic routing.
        try {
          const ranked = decisionRanker.rank({ product: user.product, operation: input.operation, kind: profile.kind, shape, contextSize: decisionContextSize(context) }, [...advisory], owner?.importedLimits);
          // Only reorder the healthy, unpinned slots. The model cannot add or bypass a candidate.
          if (Array.isArray(ranked) && ranked.length === advisory.length && new Set(ranked).size === advisory.length &&
              ranked.every(model => advisory.includes(model))) {
            let index = 0;
            const ordered = models.map(model => advisory.includes(model) ? ranked[index++] : model);
            if (ordered.some((model, i) => model !== models[i])) {
              models = ordered;
              appliedReorder = true;
            }
          }
        } catch { /* deterministic fallback remains available */ }
      }
    }

    let modelIndex = 0;
    let tried = new Set();
    const attemptedModels = new Set();
    let serverRetried = false;
    let emptyRecovered = false;
    const avoid = (model, extra = []) => [...new Set([...extra, ...coolingKeyIds(model)])];
    const approvedPick = async (exclusions) => {
      const id = await pick(user, { product: user.product, ...(exclusions.length && { excludeIds: exclusions }) }, fastPathEnabled);
      return id && !exclusions.includes(id) ? id : null;
    };
    function candidate(model, id, exclusions, attemptKind = 'primary', observedCooling) {
      attemptedModels.add(model);
      const result = { ...build(model, id, weakScope), ...(exclusions.length && { credentialExcludeIds: exclusions }) };
      // A ranking-only promotion must not survive a late toggle-off. Imported
      // recovery is still policy-approved independently of the Decision switch.
      const guard = () => {
        if (!decisionActive || !appliedReorder || models[modelIndex] === baseline[modelIndex]) return result;
        const wrap = dispatch => async context => {
          context.beginProviderPreparation?.();
          const allowed = await decisionAllowed();
          context.signal?.throwIfAborted();
          if (allowed) return dispatch(context);
          attemptedModels.delete(model); // no provider dispatch occurred
          return { status:'FAILED', usage:null, retryable:true, retryReason:'decision_disabled' };
        };
        if (result.dispatch) result.dispatch = wrap(result.dispatch);
        if (result.createDispatch) {
          const factory = result.createDispatch;
          result.createDispatch = sink => wrap(factory(sink));
        }
        return result;
      };
      // Active routing evidence is collected even when the separate shadow flag
      // is off. Record confirmed provider outcomes only, with no prompt or user ID.
      const measured = dispatch => async call => {
        const started = performance.now();
        const reply = await dispatch(call);
        try {
          const outcome = !call.signal?.aborted && classifyShadowProviderOutcome(reply);
          if (outcome) decisionRanker?.observe?.(cohort, { model, attemptKind, shape, outcome, elapsedMs: performance.now() - started });
        } catch { /* Advisory observations must not affect serving. */ }
        return reply;
      };
      if (result.dispatch) result.dispatch = measured(result.dispatch);
      if (result.createDispatch) { const factory = result.createDispatch; result.createDispatch = sink => measured(factory(sink)); }
      if (!shadow) return guard();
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
      return guard();
    }
    let initial = null;
    for (; modelIndex < models.length; modelIndex++) {
      const model = models[modelIndex];
      const exclusions = avoid(model);
      const firstId = !exclusions.includes(credentialId) ? credentialId : await approvedPick(exclusions);
      if (signal?.aborted) return null;
      // Recheck after a potentially slow alternate credential lookup; a disabled
      // setting restores the original deterministic ordering within this preparation.
      if (decisionActive && !await decisionAllowed()) {
        decisionActive = false; models = [...baseline]; modelIndex = -1;
        continue;
      }
      if (signal?.aborted) return null;
      if (firstId) {
        initial = candidate(model, firstId, exclusions);
        if (decisionActive && appliedReorder) {
          try { decisionRanker.recordAppliedReorder?.(); } catch { /* metrics are advisory */ }
        }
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
        let restorePreferred = false;
        if (decisionActive && !await decisionAllowed()) {
          // Preserve the current failed attempt for health bookkeeping, then
          // restore the deterministic order without resending earlier models.
          const current = models[modelIndex];
          restorePreferred = baseline.find(model => model === current || !attemptedModels.has(model)) !== current;
          models = [current, ...baseline.filter(model => model !== current && !attemptedModels.has(model)),
            ...(retryReason === 'decision_disabled' && baseline.includes(current) ? [current] : [])];
          modelIndex = 0;
          decisionActive = false;
        }
        if (signal?.aborted || retrySignal?.aborted) return null;
        const emptyText = retryReason === 'empty_text';
        if (emptyText && models[modelIndex] !== assigned) markEmptyModelReply(models[modelIndex], weakScope);
        if (emptyText && emptyRecovered) return null;
        if (failedId) tried.add(failedId);
        if (retryReason !== 'decision_disabled') await recordKeyHealth(user.product, failedId, providerErrorClass, models[modelIndex],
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
        if (retryReason === 'stream_error' || retryReason === 'decision_disabled' || restorePreferred) rotate = false;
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
            (providerStatus === 400 && providerErrorClass === ERROR_CLASS.MODEL_UNSUPPORTED) || retryReason === 'decision_disabled';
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
      const [base, routing, decisionStart] = await Promise.all([common(context), textRouting(context), decisionAllowed()]);
      if (!base) return null;
      const { profile, input, user, fastPathEnabled, signal } = context;
      const candidates = await textCandidates({ user, profile, input, credentialId: base.credentialId,
        routing, decisionStart, estimatedInputTokens: Math.max(0, base.reservation.units.tokens - (profile.maxOutputTokens ?? profile.outputReservationTokens ?? 0)), fastPathEnabled, signal,
        build: (providerModel, credentialId) => ({ credentialId, dispatch: createGeminiTextDispatch({
          providerModel,
          text: input.input.text,
          maxOutputTokens: profile.maxOutputTokens,
          maxResponseBytes: profile.maxResponseBytes,
          maxProviderMs: profile.maxProviderMs,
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
      const [base, routing, decisionStart] = await Promise.all([common(context), textRouting(context), decisionAllowed()]);
      if (!base) return null;
      const { profile, input, user, fastPathEnabled, signal } = context;
      const { maxEvents, maxEventBytes, maxStreamBytes, drainTimeoutMs, maxUpstreamBytes, maxLineBytes } = profile.stream;
      const candidates = await textCandidates({ user, profile, input, credentialId: base.credentialId,
        routing, decisionStart, estimatedInputTokens: Math.max(0, base.reservation.units.tokens - (profile.maxOutputTokens ?? profile.outputReservationTokens ?? 0)), fastPathEnabled, signal,
        build: (providerModel, credentialId, scope) => ({ credentialId, createDispatch: createGeminiStreamDispatch({
          onStreamFailure: input.operation === 'flow_chat' ? status => {
            markStreamFailure(providerModel, scope);
            if ([500, 502, 503, 504].includes(status)) markModelFailed(providerModel);
          } : undefined,
          onSlowFirstOutput: input.operation === 'flow_chat' ? () => markSlowFirstOutput(providerModel, scope) : undefined,
          providerModel,
          text: input.input.text,
          maxOutputTokens: profile.maxOutputTokens,
          maxUpstreamBytes,
          maxLineBytes,
          maxProviderMs: profile.maxProviderMs,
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
