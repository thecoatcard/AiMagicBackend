import { getSharedAccountQuota } from '../gateway/sharedAccountQuota.js';
import {verifiedUsagePrincipal} from '../auth/usageIdentity.js';
import { applyOwnerProductEntitlement } from '../gateway/ownerProductEntitlement.js';
import { authorizeGatewayCapability, GATEWAY_CAPABILITY_PROFILES } from '../gateway/capabilityPolicy.js';
import { getLiveSessionRecord, requestLiveCancellation, findRequestedLiveCancellations } from '../db/gatewayLiveSessions.js';
import { reportedCoatcardAppVersion } from '../gateway/reportedAppVersion.js';
import { LIVE_CONNECT_PATH, LIVE_SUBPROTOCOL, normalizeLiveLimits } from '../gateway/live/liveConstants.js';
import { createLiveDurability } from '../gateway/live/liveDurability.js';
import { attachLiveRelay } from '../gateway/live/liveRelay.js';
import { createLiveTicketStore, createRedisTicketBackend } from '../gateway/live/liveTicketStore.js';

const BODY_LIMIT = 4 * 1024;
const BODY_FIELDS = new Set(['operation', 'model', 'tools']);
const LABEL = /^[a-z][a-z0-9_-]{0,63}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// The stored ticket outlives its stated expiry a little, so an expired ticket
// is still found and its session finalized instead of silently vanishing.
const TICKET_STORE_GRACE_MS = 5000;
const CREATOR_SWEEP_MS = 1000;
const ADMISSION_TIMEOUT_MS = 10_000;
const CANCELLATION_POLL_MS = 1000;
const CANCELLATION_PAGE = 100;

async function withinAdmission(signal, task, onLate) {
  signal.throwIfAborted();
  let onAbort;
  let abandoned = false;
  const interrupted = new Promise((_, reject) => {
    onAbort = () => { abandoned = true; reject(signal.reason); };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  const work = Promise.resolve().then(() => {
    signal.throwIfAborted();
    return task();
  }).then(value => {
    if (abandoned && onLate) void Promise.resolve().then(() => onLate(value)).catch(() => {});
    return value;
  });
  try {
    return await Promise.race([interrupted, work]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

function problem(reply, status, code, error, sessionId, limitReason) {
  return reply.code(status).send({ code, error, ...(sessionId && { session_id: sessionId }), ...(limitReason && { limit_reason: limitReason }) });
}

function parseBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(key => !BODY_FIELDS.has(key))) return null;
  const { operation, model, tools = [] } = body;
  if (typeof operation !== 'string' || !LABEL.test(operation) || typeof model !== 'string' || !LABEL.test(model) ||
      !Array.isArray(tools) || tools.length > 16 || !tools.every(tool => typeof tool === 'string' && LABEL.test(tool)) ||
      new Set(tools).size !== tools.length) return null;
  return { operation, model, tools: [...tools] };
}

function profileIsLive(profile) {
  return Object.getOwnPropertyDescriptor(profile, 'kind')?.value === 'live';
}

/**
 * Live session creation plus the WebSocket relay. Disabled unless the server
 * supplies prepareLive and createUpstream: without them the route answers 503
 * GATEWAY_UNAVAILABLE and no upgrade handler is attached.
 *
 * prepareLive({ user, profile, input, signal }) returns
 *   { reservation, credentialId, limits } or a falsy value for "unavailable".
 * It performs no provider I/O. createUpstream({ handle }) returns an UpstreamLive.
 */
export async function gatewayLiveRoutes(fastify, {
  profiles = GATEWAY_CAPABILITY_PROFILES, prepareLive, createUpstream,
  ticketStore, durability, getLiveSession = getLiveSessionRecord,
  checkAuthorization, validateAccessToken, validateUsageIdentity, authExpiryMs, now = Date.now, log,
  readSharedAccountQuota = getSharedAccountQuota,
  drainGraceMs = 0, onRelay, cleanup, generationAdmissionProblem, admissionTimeoutMs = ADMISSION_TIMEOUT_MS,
  upgradeTimeoutMs, cancellationPollMs = CANCELLATION_POLL_MS,
  requestCancellation = requestLiveCancellation, readCancellations = findRequestedLiveCancellations,
} = {}) {
  if (!Number.isInteger(admissionTimeoutMs) || admissionTimeoutMs < 1 || admissionTimeoutMs > ADMISSION_TIMEOUT_MS) {
    throw new TypeError('Invalid Live admission timeout');
  }
  const enabled = typeof prepareLive === 'function' && typeof createUpstream === 'function';
  let relay = null;
  const admissionDrain = new AbortController();
  // The relay sees only upgraded connections. A cancelled handshake can also
  // release an unclaimed ticket on the creating instance, before its TTL.
  const pendingTickets = new Map();
  const applyingCancellations = new Set();
  let scanningCancellations = false;
  let scanOffset = 0;

  function forgetTicket(sessionId) {
    clearTimeout(pendingTickets.get(sessionId)?.sweep);
    pendingTickets.delete(sessionId);
  }

  async function cancelPending(sessionId, reason) {
    const entry = pendingTickets.get(sessionId);
    if (!entry) return false;
    const unused = await ticketStore.discard(entry.ticketId);
    forgetTicket(sessionId);
    if (!unused) return false;
    await durability.finalize(unused.handle, { status: 'CANCELLED', reason, usage: null });
    return true;
  }

  async function scanCancellations() {
    if (scanningCancellations || admissionDrain.signal.aborted) return;
    const ids = [...new Set([...relay.activeIds(), ...pendingTickets.keys()])];
    if (!ids.length) return;
    scanningCancellations = true;
    try {
      scanOffset %= ids.length;
      const page = Array.from({ length: Math.min(CANCELLATION_PAGE, ids.length) }, (_, i) => ids[(scanOffset + i) % ids.length]);
      scanOffset = (scanOffset + page.length) % ids.length;
      const requested = new Set(await readCancellations(page));
      if (admissionDrain.signal.aborted) return;
      for (const id of page) {
        if (!requested.has(id) || applyingCancellations.has(id)) continue;
        applyingCancellations.add(id);
        void (async () => {
          if (!await relay.cancelFromReceipt(id)) await cancelPending(id, 'client_cancelled');
        })().catch(() => {}).finally(() => applyingCancellations.delete(id));
      }
    } catch {
      // The next pass can still observe the durable request after MongoDB recovers.
    } finally {
      scanningCancellations = false;
    }
  }

  if (enabled) {
    const auth = await import('../gateway/live/liveAuth.js');
    const { getRedis } = await import('../redis/client.js');
    ticketStore ??= createLiveTicketStore({ backend: createRedisTicketBackend(getRedis), now });
    durability ??= createLiveDurability();
    checkAuthorization ??= auth.isInstallationAuthorized;
    validateAccessToken ??= auth.validateLiveAccessToken;
    authExpiryMs ??= request => auth.accessTokenExpiryMs(request.headers.authorization);
    log ??= (event, fields) => fastify.log[['live_ready','live_android_admission','live_android_terminal'].includes(event) ? 'info' : 'warn']({ event, ...fields }, 'live gateway');
    relay = attachLiveRelay({
      server: fastify.server, ticketStore, durability, createUpstream, log, drainGraceMs, upgradeTimeoutMs,
      deps: { now, checkAuthorization, validateAccessToken, onConsumed: forgetTicket,
        isCancelledBeforeConnect: async ({ sessionId, accountEmail, installationId, product }) => {
          const record = await getLiveSession({ sessionId, accountEmail, installationId, product });
          return !record || record.state !== 'OPEN' || Boolean(record.cancel_requested_at);
        }, ...(cleanup && { cleanup }) },
    });
    const cancellationPoll = setInterval(() => { void scanCancellations(); }, cancellationPollMs);
    cancellationPoll.unref();
    // Node's server.close waits for upgraded sockets. Drain them before that wait.
    fastify.addHook('preClose', async () => {
      admissionDrain.abort();
      clearInterval(cancellationPoll);
      await relay.close();
      await Promise.allSettled([...pendingTickets.keys()].map(id => cancelPending(id, 'drained')));
    });
    onRelay?.(relay);
  }

  fastify.post('/v1/ai/live/sessions', { bodyLimit: BODY_LIMIT }, async (request, reply) => {
    const user = request.user;
    if (user?.sessionVersion !== 'v2' || !user.email || !user.installationId || !user.product) {
      return problem(reply, 401, 'UNAUTHORIZED', 'Installation session required');
    }
    if (!enabled || relay.isDraining()) return problem(reply, 503, 'GATEWAY_UNAVAILABLE', 'Gateway temporarily unavailable');
    const idempotencyKey = request.headers['idempotency-key'];
    const input = parseBody(request.body);
    if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY.test(idempotencyKey) || !input) {
      return problem(reply, 400, 'INVALID_REQUEST', 'A valid request body and Idempotency-Key header are required');
    }
    const policy = authorizeGatewayCapability({ ...input, product: user.product }, profiles);
    if (!policy.allowed || !profileIsLive(policy.profile)) {
      return problem(reply, 403, 'CAPABILITY_DENIED', 'The requested capability is unavailable');
    }

    const android = user.product === 'flow_android';
    const admissionStarted = performance.now();
    const stageTimes = {};
    const measure = android ? async (name, task) => {
      const started = performance.now();
      try { return await task(); }
      finally { stageTimes[name] = Math.round(performance.now() - started); }
    } : (_name, task) => task();
    let handle;
    let stored;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, admissionDrain.signal, AbortSignal.timeout(admissionTimeoutMs)]);
    const finalizeUnused = (unused, reason) =>
      durability.finalize(unused, { status: 'CANCELLED', reason, usage: null });
    const disconnected = () => {
      if (reply.raw.writableFinished) return;
      controller.abort();
      if (stored) void cancelPending(handle.sessionId, 'client_disconnected').catch(() => {});
    };
    reply.raw.once('close', disconnected);
    try {
      const generationProblem = await measure('flagsMs', () => withinAdmission(signal, () => generationAdmissionProblem?.()));
      if (generationProblem) return problem(reply, 503, generationProblem.code, generationProblem.error);
      const expiresAt = await measure('expiryMs', () => withinAdmission(signal, () => authExpiryMs(request)));
      if (!Number.isFinite(expiresAt) || expiresAt <= now()) return problem(reply, 401, 'UNAUTHORIZED', 'Installation session required');
      if (reply.raw.destroyed) return;
      const prepare = () => prepareLive({ user, profile: policy.profile, input: { operation: input.operation, model: input.model }, signal });
      const verify = () => verifiedUsagePrincipal(request, validateUsageIdentity).catch(() => null);
      let prepared, usagePrincipal, androidSharedQuota, limits;
      if (android) {
        // These are independent, read-only preflight operations. No quota
        // reservation, credential lease, provider request or ticket can happen
        // until all complete and the same verified principal passes.
        [prepared, usagePrincipal, androidSharedQuota] = await measure('preflightMs', () =>
          withinAdmission(signal, () => Promise.all([
            measure('prepareMs', prepare),
            measure('verifiedIdentityMs', verify),
            measure('sharedQuotaMs', readSharedAccountQuota),
          ])));
        signal.throwIfAborted();
        if (!usagePrincipal) return problem(reply,403,'FORBIDDEN','Verified Android installation required');
      } else {
        // Preserve the existing desktop admission order.
        prepared = await withinAdmission(signal, prepare);
        signal.throwIfAborted();
        if (!prepared) return problem(reply, 503, 'GATEWAY_UNAVAILABLE', 'Gateway temporarily unavailable');
        limits = normalizeLiveLimits(prepared.limits);
        usagePrincipal = await withinAdmission(signal,verify);
      }
      signal.throwIfAborted();
      if (!prepared) return problem(reply, 503, 'GATEWAY_UNAVAILABLE', 'Gateway temporarily unavailable');
      limits ??= normalizeLiveLimits(prepared.limits);
      const reportedAppVersion = reportedCoatcardAppVersion(user.product, request.headers['x-coatcard-app-version']);
      const {usageAccountId:_untrustedUsageAccountId,...admissionUser}=user;
      const result = await measure('durableAdmissionMs', () => withinAdmission(signal, () => durability.admit({
        user:{...admissionUser,...(usagePrincipal&&{usageAccountId:usagePrincipal.verifiedAccountId})}, operation: input.operation, model: input.model, tools: input.tools, idempotencyKey,
        prepared: { ...prepared, reservation: applyOwnerProductEntitlement(androidSharedQuota ? { ...prepared.reservation, sharedAccountQuota: androidSharedQuota } : prepared.reservation, usagePrincipal), limits }, signal,
        ...(reportedAppVersion && { reportedAppVersion }),
      }), result => result?.status === 'admitted' && finalizeUnused(result.handle, 'admission_aborted')));
      if (result.status === 'admitted') handle = result.handle;
      signal.throwIfAborted();
      switch (result.status) {
        case 'admitted': break;
        case 'replayed':
          // The ticket was shown once and is never reissued.
          return reply.code(200).send({ session_id: result.requestId, state: result.state });
        case 'conflict':
          return problem(reply, 409, 'IDEMPOTENCY_CONFLICT', 'This key was already used with a different payload', result.requestId);
        case 'denied': {
          const limitReason = result.reason === 'concurrent' ? 'concurrent'
            : result.reason === 'requests' || result.reason === 'tokens' ? 'quota' : undefined;
          return problem(reply, 429, 'QUOTA_EXCEEDED', 'Gateway quota exceeded for this request', result.requestId, limitReason);
        }
        default:
          return problem(reply, 503, 'GATEWAY_UNAVAILABLE', 'Gateway temporarily unavailable', result.requestId);
      }
      if (relay.isDraining()) throw new Error('Live relay draining');
      if (expiresAt <= now()) {
        void Promise.resolve().then(() => finalizeUnused(handle, 'admission_aborted')).catch(() => {});
        if (!reply.raw.destroyed) return problem(reply, 401, 'UNAUTHORIZED', 'Installation session required');
        return;
      }

      const ticketExpiresAt = now() + limits.ticketTtlMs;
      stored = await measure('ticketIssueMs', () => withinAdmission(signal, () => ticketStore.issue(
        { handle, authExpiresAt: expiresAt, ticketExpiresAt },
        limits.ticketTtlMs + TICKET_STORE_GRACE_MS,
      ), late => ticketStore.discard(late.ticketId)));
      // Keep only the hash. DELETE, upgrade and the expiry sweep compete
      // for the same atomic take, so exactly one path owns finalization.
      const { ticketId } = stored;
      const sweep = setTimeout(() => {
        void cancelPending(handle.sessionId, 'ticket_expired').catch(() => forgetTicket(handle.sessionId));
      }, limits.ticketTtlMs + CREATOR_SWEEP_MS);
      sweep.unref();
      pendingTickets.set(handle.sessionId, { ticketId, sweep });
      if (signal.aborted || reply.raw.destroyed || relay.isDraining()) {
        void cancelPending(handle.sessionId, 'admission_aborted').catch(() => {});
        if (reply.raw.destroyed) return;
        return problem(reply, 503, 'GATEWAY_UNAVAILABLE', 'Gateway temporarily unavailable', handle.sessionId);
      }

      if (expiresAt <= now() || ticketExpiresAt <= now()) {
        void cancelPending(handle.sessionId, 'admission_aborted').catch(() => {});
        return expiresAt <= now() ? problem(reply, 401, 'UNAUTHORIZED', 'Installation session required')
          : problem(reply, 503, 'GATEWAY_UNAVAILABLE', 'Gateway temporarily unavailable', handle.sessionId);
      }

      reply.header('Cache-Control', 'no-store');
      return reply.code(201).send({
        session_id: handle.sessionId,
        installation_id: handle.installationId,
        ticket: stored.ticket,
        ticket_expires_at: new Date(ticketExpiresAt).toISOString(),
        connect_path: LIVE_CONNECT_PATH,
        subprotocol: LIVE_SUBPROTOCOL,
        limits: {
          max_session_ms: limits.maxSessionMs,
          max_audio_frame_bytes: limits.maxAudioFrameBytes,
          max_message_bytes: limits.maxMessageBytes,
          max_frames_per_second: limits.maxFramesPerSecond,
          max_bytes_per_second: limits.maxBytesPerSecond,
        },
      });
    } catch {
      // An admitted session whose ticket could not be issued never ran upstream.
      if (handle && !stored) {
        const reason = signal.aborted || relay.isDraining() ? 'admission_aborted' : 'ticket_issue_failed';
        void Promise.resolve().then(() => finalizeUnused(handle, reason)).catch(() => {});
      }
      if (!reply.raw.destroyed) return problem(reply, 503, 'GATEWAY_UNAVAILABLE', 'Gateway temporarily unavailable', handle?.sessionId);
    } finally {
      if (android) {
        try {
          log('live_android_admission', {
            product: 'flow_android', operation: 'android_voice',
            statusCode: reply.statusCode, disconnected: reply.raw.destroyed === true,
            totalMs: Math.round(performance.now() - admissionStarted),
            httpElapsedMs: Math.round(reply.elapsedTime), ...stageTimes,
          });
        } catch { /* Diagnostics cannot change admission. */ }
      }
    }
  });

  fastify.delete('/v1/ai/live/sessions/:sessionId', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const user = request.user;
    if (user?.sessionVersion !== 'v2' || !user.email || !user.installationId || !user.product) {
      return problem(reply, 401, 'UNAUTHORIZED', 'Installation session required');
    }
    if (!enabled) return problem(reply, 503, 'GATEWAY_UNAVAILABLE', 'Gateway temporarily unavailable');
    const { sessionId } = request.params;
    if (typeof sessionId !== 'string' || !UUID.test(sessionId)) {
      return problem(reply, 404, 'NOT_FOUND', 'Session not found');
    }
    const id = sessionId.toLowerCase();
    const owner = { accountEmail: user.email, installationId: user.installationId, product: user.product };
    try {
      const local = await relay.terminateSession(id, owner);
      if (local.status === 'closed') {
        return reply.code(200).send({ session_id: id, state: local.state });
      }
      const record = await getLiveSession({ sessionId: id, ...owner });
      if (!record) return problem(reply, 404, 'NOT_FOUND', 'Session not found');
      if (record.state !== 'OPEN') {
        return reply.code(200).send({ session_id: id, state: record.state });
      }
      // getLiveSession above verified the account, product and installation.
      if (await cancelPending(id, 'client_cancelled')) return reply.code(200).send({ session_id: id, state: 'CANCELLED' });
      const requested = await requestCancellation({ sessionId: id, ...owner });
      if (requested?.cancel_requested_at) {
        // Other replicas will observe this receipt before connecting or on the
        // next owning relay poll. Do not report terminal state before that.
        return reply.code(202).send({ session_id: id, state: 'OPEN', cancel_requested: true });
      }
      const refreshed = await getLiveSession({ sessionId: id, ...owner });
      if (!refreshed) return problem(reply, 404, 'NOT_FOUND', 'Session not found');
      if (refreshed.state !== 'OPEN') return reply.code(200).send({ session_id: id, state: refreshed.state });
      return problem(reply, 503, 'GATEWAY_UNAVAILABLE', 'Live cancellation could not be confirmed', id);
    } catch {
      return problem(reply, 503, 'GATEWAY_UNAVAILABLE', 'Gateway temporarily unavailable', id);
    }
  });
}
