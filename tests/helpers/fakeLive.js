import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';

export const SECRET = 'AIza-fixture-provider-secret';
export const PROVIDER_URL = 'https://generativelanguage.googleapis.com/ws/fixture';

/** Fake UpstreamLive. Tests drive it with emit() and inspect `sent`. */
export function createFakeUpstreamLive(options = {}) {
  let handler = () => {};
  const upstream = {
    sent: [],
    connected: false,
    closed: false,
    aborted: false,
    connect: vi.fn(async ({ signal } = {}) => {
      if (options.connectDelayMs) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, options.connectDelayMs);
          signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')); }, { once: true });
          upstream.cancelConnect = () => { clearTimeout(timer); reject(new Error('aborted')); };
        });
      }
      if (options.failConnect) throw new Error(`provider rejected key ${SECRET} at ${PROVIDER_URL}`);
      upstream.connected = true;
    }),
    sendFrame: vi.fn(async frame => {
      if (options.failSend) throw new Error(`send failed ${SECRET}`);
      upstream.sent.push(frame);
      await options.onSend?.(frame, upstream);
    }),
    onFrame(fn) { handler = fn; },
    close: vi.fn(async () => {
      upstream.closed = true;
      if (options.hangClose) await new Promise(() => {});
    }),
    abort: vi.fn(() => { upstream.aborted = true; upstream.cancelConnect?.(); }),
    emit(frame) { handler(frame); },
  };
  return upstream;
}

/** Minimal ws WebSocket stand-in for unit tests. */
export class FakeSocket extends EventEmitter {
  constructor() {
    super();
    this.readyState = 1;
    this.bufferedAmount = 0;
    this.sent = [];
    this.closeCode = null;
  }
  send(data, options, callback) {
    this.sent.push({ data, binary: options?.binary === true });
    callback?.();
  }
  close(code) {
    this.closeCode = code;
    this.readyState = 3;
    setImmediate(() => this.emit('close', code));
  }
  terminate() { this.readyState = 3; }
  ping() {}
  receiveJson(frame) { this.emit('message', Buffer.from(JSON.stringify(frame)), false); }
  receiveBinary(buffer) { this.emit('message', buffer, true); }
  frames() {
    return this.sent.filter(item => !item.binary).map(item => JSON.parse(item.data));
  }
}

/** In-memory stand-ins for the Mongo and Redis calls behind the live durability layer. */
export function createFakeLiveDeps({ denyReserve = false, failCheckpoint = false, noCredential = false } = {}) {
  const state = {
    admissions: new Map(),
    states: new Map(),
    events: [],
    checkpoints: [],
    attempts: [],
    sessions: new Map(),
    order: [],
    releases: { reservation: 0, credential: 0 },
  };
  const step = name => state.order.push(name);
  const deps = {
    ensureIndexes: async () => {},
    createOrGetAdmission: vi.fn(async input => {
      const key = [input.accountEmail.toLowerCase(), input.installationId, input.product, input.operation, input.idempotencyKey].join('|');
      const hash = JSON.stringify(input.payload);
      const existing = state.admissions.get(key);
      if (existing) {
        return { status: existing.hash === hash ? 'replayed' : 'conflict', admission: { ...existing.admission, state: state.states.get(existing.admission.request_id) } };
      }
      const admission = {
        request_id: randomUUID(), account_email: input.accountEmail.toLowerCase(),
        installation_id: input.installationId, product: input.product, operation: input.operation,
      };
      state.admissions.set(key, { hash, admission });
      state.states.set(admission.request_id, 'ADMITTED');
      step('admission');
      return { status: 'created', admission: { ...admission, state: 'ADMITTED' } };
    }),
    reserveGatewayQuota: vi.fn(async () => {
      step('reserve');
      return denyReserve ? { allowed: false, reason: 'concurrent_limit' } : { allowed: true, reason: 'reserved', leaseToken: randomUUID() };
    }),
    confirmAdmissionReservation: vi.fn(async ({ requestId }) => move(requestId, 'ADMITTED', 'RESERVED')),
    claimAdmissionDispatch: vi.fn(async ({ requestId }) => move(requestId, 'RESERVED', 'DISPATCHING')),
    transitionAdmission: vi.fn(async ({ requestId, from, to }) => move(requestId, from, to)),
    acquireGatewayCredential: vi.fn(async ({ credentialId, product }) => (noCredential ? null : { credentialId, leaseToken: randomUUID(), product })),
    releaseGatewayCredential: vi.fn(async () => { state.releases.credential += 1; return true; }),
    finalizeGatewayReservation: vi.fn(async () => { state.releases.reservation += 1; return true; }),
    beginProviderAttempt: vi.fn(async ({ requestId }) => {
      step('attempt');
      const attempt = { attempt_id: randomUUID(), request_id: requestId };
      state.attempts.push(attempt);
      return attempt;
    }),
    finishProviderAttempt: vi.fn(async () => ({ status: 'finished' })),
    appendGatewayUsageEvent: vi.fn(async event => { state.events.push(event); return { status: 'created' }; }),
    createLiveSessionRecord: vi.fn(async input => { state.sessions.set(input.sessionId, { ...input, state: 'OPEN' }); }),
    appendLiveCheckpoint: vi.fn(async input => {
      if (failCheckpoint) throw new Error('mongo down');
      state.checkpoints.push(input);
      return { status: 'created' };
    }),
    finishLiveSessionRecord: vi.fn(async ({ sessionId, status, reason }) => {
      Object.assign(state.sessions.get(sessionId) ?? {}, { state: status, reason });
      return { status: 'finished' };
    }),
  };
  function move(requestId, from, to) {
    if (state.states.get(requestId) !== from) return { status: 'not_found_or_state_changed' };
    state.states.set(requestId, to);
    return { status: 'transitioned' };
  }
  return { deps, state };
}
