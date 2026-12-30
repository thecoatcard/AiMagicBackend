import { ANDROID_NAVIGATION_PLAN_OPERATION, ANDROID_NAVIGATION_PLAN_INSTRUCTION, androidNavigationPlanEnabled, parseAndroidNavigationPlan } from '../gateway/androidNavigationPlan.js';
import { ANDROID_NEXT_STEP_OPERATION, ANDROID_NEXT_STEP_CONSENT, ANDROID_NEXT_STEP_INSTRUCTION, androidNextStepEnabled, parseAndroidNextStepSnapshot, parseAndroidNextStep } from '../gateway/androidNextStep.js';
import {createRunTrace} from '../logging/flowTrace.js';
import {verifiedUsagePrincipal} from '../auth/usageIdentity.js';
import { authorizeGatewayCapability, GATEWAY_CAPABILITY_PROFILES } from '../gateway/capabilityPolicy.js';
import { config } from '../config.js';
import { executeGatewayRequest } from '../gateway/executeGatewayRequest.js';
import { executeFastRequest } from '../gateway/fast/executeFastRequest.js';
import { createSseStream } from '../gateway/sseStream.js';
import { ANDROID_ACTION_CLASSIFIER_INSTRUCTION, parseAndroidAction } from '../gateway/androidAction.js';
import { ANDROID_SCREEN_HELP_OPERATION, ANDROID_SCREEN_HELP_CONSENT, ANDROID_SCREEN_HELP_PROMPT, ANDROID_SCREEN_HELP_INSTRUCTION, androidScreenHelpEnabled } from '../gateway/androidScreenHelp.js';
import { parseControlProposal } from '../gateway/controlAction.js';
import { parseGenerateInput } from '../gateway/requestContract.js';
import { abortablePreparation } from '../gateway/abortablePreparation.js';
import { getSharedAccountQuota } from '../gateway/sharedAccountQuota.js';
import { applyOwnerProductEntitlement } from '../gateway/ownerProductEntitlement.js';
import {boundRecoveryPrincipal,defaultRecoveryIdentity,RECOVERY_UUID} from '../gateway/recoveryContract.js';
import { findGatewayAdmissionReplay } from '../db/admissions.js';
import { findFastAdmissionReplay, findLegacyFastAdmissionReplay } from '../gateway/fast/fastStore.js';

// Embed bodies are small. Generate and stream may carry inline base64 attachments;
// the per-profile attachment limits in capabilityPolicy.js stay below this.
const EMBED_BODY_LIMIT = 64 * 1024;
const INLINE_BODY_LIMIT = 16 * 1024 * 1024;
const BODY_FIELDS = new Set(['operation', 'model', 'input', 'tools']);
const LABEL = /^[a-z][a-z0-9_-]{0,63}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_EMBED_TEXTS = 32;
const MAX_EMBED_DIMENSIONS = 3072;
const MAX_SPEAK_CHARS = 1200;
const PENDING = new Set(['ADMITTED', 'RESERVED', 'DISPATCHING']);
const TERMINAL = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED']);
const QUOTA_REASONS = new Set(['requests', 'tokens', 'concurrent', 'recovering']);

function parseBody(body, kind, product) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(key => !BODY_FIELDS.has(key))) return null;
  const { operation, model, input, tools = [] } = body;
  if (typeof operation !== 'string' || !LABEL.test(operation) ||
      typeof model !== 'string' || !LABEL.test(model) ||
      !input || typeof input !== 'object' || Array.isArray(input)) return null;
  if (kind === 'embed') {
    const texts = input.texts;
    if (Object.keys(input).length !== 1 || Object.hasOwn(body, 'tools') || !Object.hasOwn(input, 'texts') ||
        !Array.isArray(texts) || texts.length === 0 || texts.length > MAX_EMBED_TEXTS ||
        !Array.from(texts).every(text => typeof text === 'string' && text.trim().length > 0)) return null;
    return { operation, model, input: { texts: [...texts] } };
  }
  if (kind === 'speak') {
    const text = input.text;
    if (Object.keys(input).length !== 1 || Object.hasOwn(body, 'tools') || typeof text !== 'string' ||
        text.trim().length === 0 || text.length > MAX_SPEAK_CHARS) return null;
    return { operation, model, input: { text } };
  }
  const parsedInput = parseGenerateInput(input, { providerContext: product === 'flow' });
  if (!parsedInput || !Array.isArray(tools) || tools.length > 16 ||
      !Array.from(tools).every(tool => typeof tool === 'string' && LABEL.test(tool)) ||
      new Set(tools).size !== tools.length) return null;
  return { operation, model, input: parsedInput, tools };
}

function profileAllowsKind(profile, kind) {
  const configured = Object.getOwnPropertyDescriptor(profile, 'kind');
  return configured ? configured.value === kind : kind === 'generate';
}

function outputFields(kind, payload, value, profile) {
  // A stream success is delivered as events, never as a JSON body.
  if (kind === 'stream') return null;
  if (kind === 'generate' && profile?.outputSchema === 'android_next_step') {
    const proposal = parseAndroidNextStep(value,payload.input.text);
    return proposal ? {text:JSON.stringify(proposal)} : null;
  }
  if (kind === 'generate' && profile?.outputSchema === 'android_navigation_plan') {
    const plan = parseAndroidNavigationPlan(value, payload.input.text);
    return plan ? {text:JSON.stringify(plan)} : null;
  }
  if (kind === 'generate' && profile?.outputSchema === 'android_action') {
    const proposal = parseAndroidAction(value);
    return proposal ? { text: JSON.stringify(proposal) } : null;
  }
  if (kind === 'generate' && profile?.outputSchema === 'control_action') {
    // Control proposals are checked for shape and size. The text stays the validated JSON.
    const proposal = typeof value === 'string' ? parseControlProposal(value) : null;
    return proposal ? { text: JSON.stringify(proposal) } : null;
  }
  if (kind === 'generate' && profile?.androidScreenHelpOnly === true) {
    return typeof value === 'string' && value.trim().length > 0 && Buffer.byteLength(value,'utf8') <= profile.maxResponseBytes &&
      !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value) ? {text:value} : null;
  }
  if (kind === 'generate') return typeof value === 'string' ? { text: value } : null;
  if (kind === 'speak') {
    const { audio, mimeType, sampleRate } = value ?? {};
    return typeof audio === 'string' && audio.length > 0 && typeof mimeType === 'string' && Number.isInteger(sampleRate)
      ? { audio, mime_type: mimeType, sample_rate: sampleRate } : null;
  }
  const vectors = value?.embeddings;
  const dimensions = vectors?.[0]?.length;
  if (!Array.isArray(vectors) || vectors.length !== payload.input.texts.length ||
      !Number.isInteger(dimensions) || dimensions < 1 || dimensions > MAX_EMBED_DIMENSIONS ||
      !Array.from(vectors).every(vector => Array.isArray(vector) && vector.length === dimensions &&
        Array.from(vector).every(Number.isFinite))) return null;
  return { embeddings: vectors };
}

function sendProblem(reply, status, code, error, requestId) {
  return reply.code(status).send({ code, error, ...(requestId && { request_id: requestId }) });
}

function serializeResult(reply, result, kind, payload, profile) {
  const requestId = result.requestId;
  switch (result.status) {
    case 'succeeded': {
      const output = ["android_action","android_navigation_plan","android_next_step"].includes(profile?.outputSchema) && result.finishReason === "MAX_TOKENS" ? null : outputFields(kind, payload, result.value, profile);
      if (output) return { request_id: requestId, model_used: payload.model, ...output, ...(result.usage && { usage: result.usage }),
        ...(result.finishReason === 'MAX_TOKENS' && { truncated: true }) };
      console.warn(`[gateway] ${kind} failed: invalid_provider_response`, { requestId });
      return sendProblem(reply, 502, 'INVALID_PROVIDER_RESPONSE', 'Provider response could not be read', requestId);
    }
    case 'replayed':
      if (PENDING.has(result.state) || TERMINAL.has(result.state)) {
        return reply.code(PENDING.has(result.state) ? 202 : 200).send({ request_id: requestId, state: result.state });
      }
      // A replay of UNRESOLVED carries the same explicit outcome warning.
      return sendProblem(reply, 409, 'OUTCOME_UNKNOWN', 'The original request outcome is unknown', requestId);
    case 'conflict':
      return sendProblem(reply, 409, 'IDEMPOTENCY_CONFLICT', 'This key was already used with a different payload', requestId);
    case 'denied': {
      if (result.reason === 'hour_changed') {
        return sendProblem(reply.header('Retry-After', '1'), 503, 'GATEWAY_UNAVAILABLE', 'Gateway quota is resetting', requestId);
      }
      const isPreAdmissionConcurrent = result.reason === 'concurrent' && !requestId;
      const limitReason = result.reason === 'concurrent' ? 'concurrent'
        : result.reason === 'requests' || result.reason === 'tokens' ? 'quota'
          : result.reason === 'recovering' ? 'recovering' : undefined;
      const retryAfter = result.reason === 'concurrent' || result.reason === 'recovering' ? 1
        : Number.isSafeInteger(result.retryAfterSeconds) && result.retryAfterSeconds > 0 ? result.retryAfterSeconds : undefined;
      if (retryAfter !== undefined) reply.header('Retry-After', String(retryAfter));
      // Preserve the exact 3-field pre-admission concurrent contract required by
      // deployed/desktop clients (`code`, `error`, `quota_reason` + `Retry-After: 1`).
      if (isPreAdmissionConcurrent) {
        return reply.code(429).send({
          code: 'QUOTA_EXCEEDED',
          error: 'Gateway quota exceeded for this request',
          quota_reason: 'concurrent',
        });
      }
      return reply.code(429).send({
        code: 'QUOTA_EXCEEDED',
        error: 'Gateway quota exceeded for this request',
        ...(requestId && { request_id: requestId }),
        ...(QUOTA_REASONS.has(result.reason) && { quota_reason: result.reason }),
        ...(limitReason && { limit_reason: limitReason }),
        ...(retryAfter !== undefined && { retry_after: retryAfter }),
      });
    }
    case 'failed':
      return sendProblem(reply, 502, 'PROVIDER_FAILED', 'The provider could not complete the request', requestId);
    case 'cancelled':
      return sendProblem(reply, 409, 'REQUEST_CANCELLED', 'The request was cancelled', requestId);
    case 'unresolved':
      return sendProblem(reply, 409, 'OUTCOME_UNKNOWN', 'The original request outcome is unknown', requestId);
    default:
      return sendProblem(reply, 503, 'GATEWAY_UNAVAILABLE', 'Gateway temporarily unavailable', requestId);
  }
}

/**
 * Server-owned wiring supplies installed capabilities and prepares the quota,
 * credential selection, and adapter. Preparation performs no provider I/O.
 */
export async function gatewayInferenceRoutes(fastify, {
  profiles = GATEWAY_CAPABILITY_PROFILES, prepare, prepareEmbed, prepareStream, prepareSpeak, generationAdmissionProblem,validateRecoveryIdentity=defaultRecoveryIdentity,validateUsageIdentity,
} = {}) {
  registerOperation(fastify, 'generate', profiles, prepare, generationAdmissionProblem,validateRecoveryIdentity,validateUsageIdentity);
  registerOperation(fastify, 'embed', profiles, prepareEmbed, generationAdmissionProblem,validateRecoveryIdentity,validateUsageIdentity);
  registerOperation(fastify, 'stream', profiles, prepareStream, generationAdmissionProblem,validateRecoveryIdentity,validateUsageIdentity);
  registerOperation(fastify, 'speak', profiles, prepareSpeak, generationAdmissionProblem,validateRecoveryIdentity,validateUsageIdentity);
}

// Shared by every operation: session, idempotency key, body and capability policy.
// Returns null after sending the problem response.
function admitRequest(request, reply, kind, profiles, prepare) {
  const user = request.user;
  if (user?.sessionVersion !== 'v2' || !user.email || !user.installationId || !user.product) {
    sendProblem(reply, 401, 'UNAUTHORIZED', 'Installation session required');
    return null;
  }
  if (typeof prepare !== 'function') {
    sendProblem(reply, 503, 'GATEWAY_UNAVAILABLE', 'Gateway temporarily unavailable');
    return null;
  }
  const idempotencyKey = request.headers['idempotency-key'];
  const input = parseBody(request.body, kind, user.product);
  if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY.test(idempotencyKey) || !input) {
    sendProblem(reply, 400, 'INVALID_REQUEST', 'A valid request body and Idempotency-Key header are required');
    return null;
  }
  const navigationPlan = input.operation === ANDROID_NAVIGATION_PLAN_OPERATION;
  if (navigationPlan) {
    reply.header('Cache-Control','no-store');
    if (user.product !== 'flow_android' || !androidNavigationPlanEnabled(config) || !RECOVERY_UUID.test(idempotencyKey) ||
        !Array.isArray(request.body?.tools) || request.body.tools.length !== 0) {
      sendProblem(reply,403,'CAPABILITY_DENIED','Reviewed Android navigation proposals are unavailable');
      return null;
    }
  }
  const nextStep = input.operation === ANDROID_NEXT_STEP_OPERATION;
  if (nextStep) {
    reply.header('Cache-Control','no-store');
    if (kind !== 'generate' || user.product !== 'flow_android' || !androidNextStepEnabled(config) ||
        request.headers['x-flow-android-next-step-consent'] !== ANDROID_NEXT_STEP_CONSENT ||
        !parseAndroidNextStepSnapshot(input.input.text) ||
        !RECOVERY_UUID.test(idempotencyKey) || !Array.isArray(request.body?.tools) || request.body.tools.length !== 0) {
      sendProblem(reply,403,'CAPABILITY_DENIED','Consented semantic Android proposals are unavailable');
      return null;
    }
  }
  const visualHelp = input.operation === ANDROID_SCREEN_HELP_OPERATION;
  if (visualHelp) {
    reply.header('Cache-Control','no-store');
    if (user.product !== 'flow_android' || !androidScreenHelpEnabled(config) ||
        request.headers['x-flow-android-visual-consent'] !== ANDROID_SCREEN_HELP_CONSENT ||
        !RECOVERY_UUID.test(idempotencyKey) ||
        !Array.isArray(request.body?.tools) || request.body.tools.length !== 0) {
      sendProblem(reply,403,'CAPABILITY_DENIED','Consented Android screen help is unavailable');
      return null;
    }
  }
  const policy = authorizeGatewayCapability({ ...input, product: user.product }, profiles);
  if (!policy.allowed || !profileAllowsKind(policy.profile, kind)) {
    sendProblem(reply, 403, 'CAPABILITY_DENIED', 'The requested capability is unavailable');
    return null;
  }
  if (policy.profile.outputSchema === "android_action") {
    input.input = { text: input.input.text, systemInstruction: ANDROID_ACTION_CLASSIFIER_INSTRUCTION, temperature: 0 };
  }
  if (navigationPlan) {
    input.input = { text:input.input.text, systemInstruction:ANDROID_NAVIGATION_PLAN_INSTRUCTION, temperature:0 };
  }
  if (nextStep) {
    // Canonical reconstruction, not original JSON: only opaque IDs and enums.
    input.input = { text:JSON.stringify(parseAndroidNextStepSnapshot(input.input.text)),
      systemInstruction:ANDROID_NEXT_STEP_INSTRUCTION, temperature:0 };
  }
  if (visualHelp) {
    // Fixed, server-owned question and instruction. The client cannot supply
    // history, tools, arbitrary questions, or its own system instruction.
    input.input = { text: ANDROID_SCREEN_HELP_PROMPT, systemInstruction: ANDROID_SCREEN_HELP_INSTRUCTION,
      temperature: 0, images: input.input.images };
  }
  const admissionRequest = {
    accountEmail: user.email,
    installationId: user.installationId,
    product: user.product,
    operation: input.operation,
    idempotencyKey,
    payload: kind === 'embed'
      ? { model: input.model, input: { texts: [...input.input.texts] } }
      : kind === 'speak'
        ? { model: input.model, input: { text: input.input.text } }
        : { model: input.model, input: { ...input.input }, tools: [...input.tools] },
  };
  const fastPathEnabled = user.product === 'api' || (user.product !== 'flow_android' && Boolean(config.fastPathFor?.(user.email)));
  return { user, input, profile: policy.profile, admissionRequest, fastPathEnabled };
}

function streamErrorEvent(result) {
  switch (result.status) {
    case 'failed':
      return result.partialProviderFailure === true
        ? { code: 'PROVIDER_INTERRUPTED', error: 'The model was interrupted while answering.', state: 'FAILED' }
        : { code: 'PROVIDER_FAILED', error: 'The provider could not complete the request', state: 'FAILED' };
    case 'cancelled':
      return { code: 'REQUEST_CANCELLED', error: 'The request was cancelled', state: 'CANCELLED' };
    case 'unresolved':
      return { code: 'OUTCOME_UNKNOWN', error: 'The request outcome is unknown', state: 'UNRESOLVED' };
    default:
      return { code: 'GATEWAY_UNAVAILABLE', error: 'Gateway temporarily unavailable', state: 'UNKNOWN' };
  }
}

function registerOperation(fastify, kind, profiles, prepare, generationAdmissionProblem,validateRecoveryIdentity,validateUsageIdentity) {
  fastify.post(`/v1/ai/${kind}`, { bodyLimit: kind === 'embed' || kind === 'speak' ? EMBED_BODY_LIMIT : INLINE_BODY_LIMIT }, async (request, reply) => {
    const admitted = admitRequest(request, reply, kind, profiles, prepare);
    if (!admitted) return reply;
    const recoveryHeader=request.headers['x-flow-recovery'];
    if(recoveryHeader!==undefined){
      if(recoveryHeader!=='1'||kind!=='stream'||admitted.input.operation!=='flow_chat'||!RECOVERY_UUID.test(admitted.admissionRequest.idempotencyKey))
        return sendProblem(reply,400,'INVALID_REQUEST','Unsupported recovery request');
      let principal;
      try{principal=await boundRecoveryPrincipal(request,validateRecoveryIdentity);}
      catch{return sendProblem(reply,503,'GATEWAY_UNAVAILABLE','Recovery identity unavailable');}
      if(!principal)return sendProblem(reply,403,'RECOVERY_IDENTITY_REQUIRED','Verified original installation required');
      admitted.admissionRequest.recoveryAccountId=principal.accountId;
      // Bound recovery always uses the durable authority, not an unbound
      // transient fast-path import. Old receipt conflicts remain fenced.
      admitted.fastPathEnabled=false;
      reply.header('X-Flow-Recovery','1');
    }
    const generationProblem = await generationAdmissionProblem?.();
    if (generationProblem) return sendProblem(reply, 503, generationProblem.code, generationProblem.error);
    const { user, input, profile, admissionRequest, fastPathEnabled } = admitted;

    const trace=createRunTrace({emit:event=>{request.log?.info({flowTrace:event},'gateway trace');return true;}});
    const admittedSpan=trace.begin({component:'gateway',stage:'prepare'});
    const began = performance.now();
    const timing = { beforePreparationMs: Math.round(reply.elapsedTime), fastPathEnabled };
    async function measure(stage, read) {
      const begin = performance.now();
      try { return await read(); }
      finally { timing[stage] = Math.round(performance.now() - begin); }
    }
    let executionSpan;
    let prepareMs = null, executeMs = null, firstOutputMs = null, outcome = 'not_dispatched', quotaReason = null;
    const controller = new AbortController();
    let clientDisconnected = false, sse;
    const onClose = () => {
      if (!reply.raw.writableEnded) { clientDisconnected = true; controller.abort(); }
    };
    reply.raw.once('close', onClose);
    if (reply.raw.destroyed) onClose();
    try {
      if (controller.signal.aborted) return;
      // Durable receipt lookup is independent of credential selection and quota
      // configuration. Overlap it, but leave legacy pointer adoption after
      // preparation. The executor still atomically checks the durable admission.
      // Only a fresh, immutable native installation principal may attribute a
      // receipt. Old email-only sessions and API keys stay unbound. No body or
      // client metadata can nominate this optional server-owned field.
      const usagePrincipal=await abortablePreparation(()=>verifiedUsagePrincipal(request,validateUsageIdentity).catch(()=>null),controller.signal);
      if(controller.signal.aborted)return;
      if(user.product === 'flow_android' && !usagePrincipal) return sendProblem(reply,403,'FORBIDDEN','Verified Android installation required');
      if(usagePrincipal&&(!admissionRequest.recoveryAccountId||admissionRequest.recoveryAccountId===usagePrincipal.verifiedAccountId))admissionRequest.usageAccountId=usagePrincipal.verifiedAccountId;
      const preparation = await abortablePreparation(() => Promise.all([
        measure('quotaConfigMs', getSharedAccountQuota),
        measure('providerSetupMs', () => Promise.resolve().then(() =>
          prepare({ user, profile, input, signal: controller.signal, fastPathEnabled }))).catch(() => null),
        fastPathEnabled ? null : findGatewayAdmissionReplay(admissionRequest),
      ]), controller.signal);
      if (controller.signal.aborted || !preparation) return;
      const [sharedAccountQuota, prepared, durableReplay] = preparation;
      if (controller.signal.aborted) return;
      const normalReplay = fastPathEnabled ? null : (durableReplay ??
        await findLegacyFastAdmissionReplay(admissionRequest, { maxProviderMs: profile.maxProviderMs }));
      prepareMs = Math.round(performance.now() - began);
      admittedSpan.finish(prepared?'succeeded':'unavailable',prepared?undefined:'capacity');
      if (controller.signal.aborted) return;
      if (!prepared) {
        // Preparation selects a candidate but claims no capacity. The normal
        // executor does the atomic replay check when a candidate is available;
        // a busy or unavailable pool must not hide an already accepted receipt.
        const existing = fastPathEnabled
          ? await findFastAdmissionReplay(admissionRequest, { sharedAccountQuota, maxProviderMs: profile.maxProviderMs })
          : normalReplay;
        if (controller.signal.aborted) return;
        return existing ? serializeResult(reply, existing, kind, admissionRequest.payload, profile)
          : sendProblem(reply, 503, 'GATEWAY_UNAVAILABLE', 'Gateway temporarily unavailable');
      }
      if (normalReplay) return serializeResult(reply, normalReplay, kind, admissionRequest.payload, profile);
      let execution = prepared;
      if ([ANDROID_SCREEN_HELP_OPERATION, ANDROID_NAVIGATION_PLAN_OPERATION, ANDROID_NEXT_STEP_OPERATION].includes(input.operation)) {
        // One consented image or navigation proposal request authorizes one
        // dispatch, not automatic resubmission on another credential.
        const { retry: _retry, ...singleDispatch } = prepared;
        execution = singleDispatch;
      }
      if (input.operation === ANDROID_NEXT_STEP_OPERATION) {
        // Recheck the deployment kill switch and immutable installation at the
        // actual provider dispatch boundary, not merely at request admission.
        const dispatch = execution.dispatch;
        execution = { ...execution, dispatch: async context => {
          context.beginProviderPreparation?.();
          if (context.signal?.aborted || !androidNextStepEnabled(config)) return {status:'CANCELLED',usage:null};
          const live = await verifiedUsagePrincipal(request,validateUsageIdentity).catch(()=>null);
          if (!live || live.verifiedAccountId !== usagePrincipal?.verifiedAccountId ||
              context.signal?.aborted || !androidNextStepEnabled(config)) return {status:'CANCELLED',usage:null};
          return dispatch(context);
        } };
      }
      if (kind === 'stream') {
        // The prepared context owns the byte, event and drain bounds.
        const { createDispatch, limits, retry, ...rest } = prepared;
        const proofEnabled=!!admissionRequest.recoveryAccountId&&!input.input.toolProfile&&!input.input.images?.length&&!input.input.files?.length&&!input.tools.length;
        sse = createSseStream({ reply, signal: controller.signal, limits, modelAlias: admissionRequest.payload.model,recoveryProofEnabled:proofEnabled,
          onStarted: () => { firstOutputMs = Math.round(performance.now() - began); } });
        const withProof=dispatch=>async context=>{
          if(admissionRequest.recoveryAccountId){
            try{
              const live=await boundRecoveryPrincipal(request,validateRecoveryIdentity);
              if(!live||live.accountId!==admissionRequest.recoveryAccountId||context.signal?.aborted)return {status:'CANCELLED',usage:null};
            }catch{return {status:'CANCELLED',usage:null};}
          }
          const outcome=await dispatch(context);
          let proof=outcome?.status==='SUCCEEDED'&&outcome.finishReason!=='MAX_TOKENS'?sse.recoveryProof():null;
          if(proof&&admissionRequest.recoveryAccountId){
            // Revocation suppresses any new recovery proof, without altering
            // the actual provider outcome or its authoritative usage receipt.
            try{const live=await boundRecoveryPrincipal(request,validateRecoveryIdentity);if(!live||live.accountId!==admissionRequest.recoveryAccountId)proof=null;}
            catch{proof=null;}
          }
          return proof?{...outcome,recoveryProof:proof}:outcome;
        };
        execution = { ...rest, dispatch: withProof(createDispatch(sse)),
          ...(retry && { retry: async details => {
            if (sse.started) return null;
            const next = await retry(details);
            return next && { credentialId: next.credentialId, dispatch: withProof(next.createDispatch(sse)),
              ...(next.credentialExcludeIds?.length && { credentialExcludeIds: next.credentialExcludeIds }) };
          } }),
        };
      }
      // The fast path queues result persistence and uses the same provider pool when enforced.
      const execute = fastPathEnabled ? executeFastRequest : executeGatewayRequest;
      const executionBegan = performance.now();
      executionSpan=trace.begin({component:'gateway',stage:'model',parentSpanId:admittedSpan.spanId});
      const result = await execute({
        ...execution,
        reservation: applyOwnerProductEntitlement(
          sharedAccountQuota ? { ...execution.reservation, sharedAccountQuota } : execution.reservation,
          usagePrincipal,
        ),
        // A disconnected Flow generate (e.g. background title) must not
        // hold the caller's slot for the entire 610-second provider lease.
        // Durable ambiguous receipt and provider-credential fence remain intact.
        releaseConcurrencyOnDisconnect: kind === 'stream' || (kind === 'generate' && user.product === 'flow'),
        signal: controller.signal,
        request: admissionRequest,
      });
      timing.requestId = result.requestId;
      executeMs = Math.round(performance.now() - executionBegan);
      outcome = result.status;
      const traceOutcome=({succeeded:'succeeded',failed:'failed',cancelled:'cancelled',denied:'blocked',unresolved:'unknown'})[result.status]||'unknown';
      executionSpan.finish(traceOutcome,traceOutcome==='unknown'?'outcome_unknown':undefined);
      quotaReason = QUOTA_REASONS.has(result.reason) ? result.reason : null;
      if (sse?.started) {
        if (result.status === 'succeeded') {
          return await sse.finish('completed', {
            model_used: admissionRequest.payload.model, model_alias: admissionRequest.payload.model,
            provider_model: sse.providerModel, state: 'SUCCEEDED', usage: result.usage ?? null,
            ...(result.finishReason === 'MAX_TOKENS' && { truncated: true }),
            ...(result.recoveryProof&&{output_proof:result.recoveryProof}),
          });
        }
        return await sse.finish('error', streamErrorEvent(result));
      }
      if (!reply.raw.destroyed) {
        if (input.operation === ANDROID_NEXT_STEP_OPERATION && result.status === 'succeeded') {
          if (!androidNextStepEnabled(config))
            return sendProblem(reply,403,'CAPABILITY_DENIED','Consented semantic Android proposals are unavailable');
          const live = await verifiedUsagePrincipal(request,validateUsageIdentity).catch(()=>null);
          if (!live || live.verifiedAccountId !== usagePrincipal?.verifiedAccountId || controller.signal.aborted)
            return sendProblem(reply,403,'FORBIDDEN','Verified Android installation required');
          if (!androidNextStepEnabled(config))
            return sendProblem(reply,403,'CAPABILITY_DENIED','Consented semantic Android proposals are unavailable');
        }
        return serializeResult(reply, result, kind, admissionRequest.payload, profile);
      }
    } catch {
      if (sse?.started) return await sse.finish('error', streamErrorEvent({}));
      if (!reply.raw.destroyed) {
        return sendProblem(reply, 503, 'GATEWAY_UNAVAILABLE', 'Gateway temporarily unavailable');
      }
    } finally {
      admittedSpan.finish('unknown','outcome_unknown');
      executionSpan?.finish('unknown','outcome_unknown');
      reply.raw.removeListener('close', onClose);
      // Stage and outcome only: never log prompt, account, credential, tool data.
      if (kind === 'stream' || (kind === 'generate' && user.product === 'flow')) request.log?.info({
        ...timing, product: user.product, operation: input.operation, prepareMs, executeMs, firstOutputMs,
        totalMs: Math.round(performance.now() - began),
        outcome: clientDisconnected ? 'disconnected' : outcome, quotaReason,
      }, kind === 'stream' ? '[gateway] stream stage timing' : '[gateway] generate stage timing');
    }
  });
}
