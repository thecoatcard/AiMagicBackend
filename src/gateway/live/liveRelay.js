import { WebSocketServer } from 'ws';
import {
  LIVE_CONNECT_PATH, LIVE_HARD_MAX_PAYLOAD_BYTES, LIVE_SUBPROTOCOL, LIVE_TICKET_PREFIX,
} from './liveConstants.js';
import { runLiveSession } from './liveSession.js';

const STATUS_TEXT = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 503: 'Service Unavailable' };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const MAX_PENDING_UPGRADES = 256;
const UPGRADE_TIMEOUT_MS = 5000;
const UPGRADE_DRAIN_BUDGET_MS = 5000;
const STOPPED_UPGRADE = Symbol('stopped upgrade');

function reject(socket, status) {
  if (socket.destroyed) return;
  socket.end(`HTTP/1.1 ${status} ${STATUS_TEXT[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/** The ticket travels only in Sec-WebSocket-Protocol, never in the URL. */
function readOffer(header) {
  const offered = String(header ?? '').split(',').map(part => part.trim()).filter(Boolean);
  const ticket = offered.find(part => part.startsWith(LIVE_TICKET_PREFIX))?.slice(LIVE_TICKET_PREFIX.length);
  return { hasVersion: offered.includes(LIVE_SUBPROTOCOL), ticket };
}

/**
 * Accepts WebSocket upgrades on the HTTP server and runs one Live session per
 * accepted ticket. Auth is the one-use ticket alone. Every ticket consumed is
 * either started as a session or finalized as CANCELLED, so leases never leak.
 *
 * deps: { now, checkAuthorization, validateAccessToken }
 */
export function attachLiveRelay({
  server, ticketStore, durability, createUpstream, deps, log = () => {}, path = LIVE_CONNECT_PATH, drainGraceMs = 0,
  upgradeTimeoutMs = UPGRADE_TIMEOUT_MS,
}) {
  if (!Number.isInteger(upgradeTimeoutMs) || upgradeTimeoutMs < 1 || upgradeTimeoutMs > UPGRADE_TIMEOUT_MS) {
    throw new TypeError('Invalid Live upgrade timeout');
  }
  const sessions = new Map();
  const pendingUpgrades = new Map();
  let draining = false;
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: LIVE_HARD_MAX_PAYLOAD_BYTES,
    perMessageDeflate: false,
    handleProtocols: protocols => (protocols.has(LIVE_SUBPROTOCOL) ? LIVE_SUBPROTOCOL : false),
  });

  async function cancelConsumed(record, reason) {
    try {
      await durability.finalize(record.handle, { status: 'CANCELLED', reason, usage: null });
    } catch {
      try { log('live_ticket_finalize_failed', { session_id: record.handle.sessionId }); }
      catch { /* Logging cannot keep an upgrade open. */ }
    }
  }

  async function onUpgrade(req, socket, head) {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { return reject(socket, 400); }
    if (url.pathname !== path) return;
    socket.on('error', () => {});
    // Credentials in the URL are never accepted, so any query string is refused.
    if (req.method !== 'GET' || url.search !== '') return reject(socket, 400);
    if (draining) return reject(socket, 503);
    const { hasVersion, ticket } = readOffer(req.headers['sec-websocket-protocol']);
    if (!hasVersion || !ticket) return reject(socket, 401);

    if (pendingUpgrades.size >= MAX_PENDING_UPGRADES) return reject(socket, 503);
    let record;
    let stopReason;
    let cancelTask;
    let handedOff = false;
    let interrupt;
    const stopped = new Promise(resolve => { interrupt = resolve; });
    function finalizeSpent(reason) {
      if (!record?.handle || handedOff) return null;
      cancelTask ??= cancelConsumed(record, reason);
      return cancelTask;
    }
    function stop(reason, status) {
      if (!stopReason) {
        stopReason = reason;
        interrupt(STOPPED_UPGRADE);
        if (status && !socket.destroyed) {
          reject(socket, status);
          socket.destroySoon?.();
        } else {
          socket.destroy();
        }
      }
      return finalizeSpent(stopReason);
    }
    const onClose = () => stop('upgrade_disconnected');
    // The HTTP parser has detached. Keep reading enough to observe the peer's
    // FIN; new WebSocket data must wait for the server's upgrade response.
    const onEarlyData = () => stop('upgrade_failed', 400);
    const detachPendingSocket = () => {
      socket.off('close', onClose);
      socket.off('end', onClose);
      socket.off('data', onEarlyData);
    };
    socket.once('close', onClose);
    socket.once('end', onClose);
    socket.on('data', onEarlyData);
    pendingUpgrades.set(socket, stop);
    const began = performance.now();
    let timer = setTimeout(() => stop('upgrade_timeout', 503), upgradeTimeoutMs);
    timer.unref();
    try {
      const consumed = await Promise.race([stopped, Promise.resolve().then(async () => {
        if (stopReason) return STOPPED_UPGRADE;
        record = await ticketStore.consume(ticket);
        if (record?.handle) {
          try { deps.onConsumed?.(record.handle.sessionId); } catch { /* bookkeeping only */ }
          if (stopReason) void finalizeSpent(stopReason);
        }
        return record;
      })]);
      if (consumed === STOPPED_UPGRADE || stopReason) return;
      if (!record?.handle) return reject(socket, 401);
      const expiresAt = Math.min(record.ticketExpiresAt, record.authExpiresAt);
      if (!(record.ticketExpiresAt > deps.now())) {
        reject(socket, 401);
        return finalizeSpent('ticket_expired');
      }
      if (!(record.authExpiresAt > deps.now())) {
        reject(socket, 401);
        return finalizeSpent('ticket_auth_expired');
      }
      const remaining = expiresAt - deps.now();
      if (remaining < upgradeTimeoutMs) {
        const elapsed = Math.max(0, performance.now() - began);
        clearTimeout(timer);
        timer = setTimeout(() => stop('upgrade_timeout', 503),
          Math.max(1, Math.min(remaining, upgradeTimeoutMs - elapsed)));
        timer.unref();
      }
      const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
      if (bearer) {
        // Optional second proof. The original ticket binding still applies.
        const auth = await Promise.race([stopped, Promise.resolve()
          .then(() => stopReason ? STOPPED_UPGRADE : deps.validateAccessToken(bearer)).catch(() => null)]);
        if (auth === STOPPED_UPGRADE || stopReason) return;
        const { handle } = record;
        if (!auth?.valid || auth.email?.toLowerCase() !== handle.accountEmail ||
            auth.installationId !== handle.installationId || auth.product !== handle.product) {
          reject(socket, 403);
          return finalizeSpent('binding_mismatch');
        }
      }
      if (deps.isCancelledBeforeConnect) {
        const cancelled = await Promise.race([stopped, Promise.resolve()
          .then(() => stopReason ? STOPPED_UPGRADE : deps.isCancelledBeforeConnect(record.handle))]);
        if (cancelled === STOPPED_UPGRADE || stopReason) return;
        if (cancelled) {
          reject(socket, 403);
          return finalizeSpent('client_cancelled');
        }
      }
      if (draining) {
        reject(socket, 503);
        return finalizeSpent('drained');
      }
      if (socket.destroyed || !socket.readable || !socket.writable) {
        socket.destroy();
        return finalizeSpent('upgrade_disconnected');
      }
      if (Math.min(record.ticketExpiresAt, record.authExpiresAt) <= deps.now()) {
        reject(socket, 401);
        return finalizeSpent('ticket_expired');
      }
      // With no verifyClient hook the socket handoff is synchronous.
      detachPendingSocket();
      wss.handleUpgrade(req, socket, head, ws => {
        start(ws, record);
        handedOff = true;
      });
      if (!handedOff) return finalizeSpent('upgrade_failed');
    } catch {
      if (!stopReason && !handedOff) {
        reject(socket, 503);
        return finalizeSpent('upgrade_failed');
      }
    } finally {
      clearTimeout(timer);
      detachPendingSocket();
      pendingUpgrades.delete(socket);
    }
  }

  function start(ws, record) {
    const { handle } = record;
    let upstream;
    try {
      upstream = createUpstream({ handle });
    } catch {
      ws.close(4503, 'GATEWAY_UNAVAILABLE');
      void cancelConsumed(record, 'upstream_unavailable');
      return;
    }
    const session = runLiveSession({
      socket: ws, handle, authExpiresAt: record.authExpiresAt, upstream, durability, deps, log,
    });
    sessions.set(handle.sessionId, session);
    void session.done.finally(() => sessions.delete(handle.sessionId));
  }

  server.on('upgrade', onUpgrade);

  /**
   * Stops accepting upgrades, warns sessions, waits up to graceMs for them to
   * end on their own, then ends the rest with a close frame and a final event.
   */
  async function drain({ graceMs = 0 } = {}) {
    draining = true;
    const cancellations = [...pendingUpgrades.values()].map(stop => stop('drained')).filter(Boolean);
    let upgradeDrainTimer;
    const pendingDrain = cancellations.length ? Promise.race([
      Promise.allSettled(cancellations),
      new Promise(resolve => { upgradeDrainTimer = setTimeout(resolve, UPGRADE_DRAIN_BUDGET_MS); }),
    ]).finally(() => clearTimeout(upgradeDrainTimer)) : null;
    const active = [...sessions.values()];
    active.forEach(session => session.notifyDraining());
    if (graceMs > 0 && active.length > 0) {
      await Promise.race([Promise.allSettled(active.map(session => session.done)), sleep(graceMs)]);
    }
    await Promise.allSettled([...sessions.values()].map(session => session.drain()));
    await Promise.allSettled(active.map(session => session.done));
    await pendingDrain;
  }

  async function close() {
    await drain({ graceMs: drainGraceMs });
    server.off('upgrade', onUpgrade);
    await new Promise(resolve => wss.close(resolve));
  }

  async function terminateSession(sessionId, { accountEmail, installationId, product }) {
    const session = sessions.get(sessionId);
    if (!session) return { status: 'not_found' };
    const { owner } = session;
    if (!owner || owner.accountEmail !== accountEmail.toLowerCase() ||
        owner.installationId !== installationId || owner.product !== product) {
      return { status: 'not_found' };
    }
    const terminal = await session.cancel();
    return { status: 'closed', state: terminal.status };
  }

  async function cancelFromReceipt(sessionId) {
    const session = sessions.get(sessionId);
    if (!session) return false;
    await session.cancel();
    return true;
  }

  return { drain, close, terminateSession, cancelFromReceipt, activeIds: () => [...sessions.keys()],
    isDraining: () => draining, activeCount: () => sessions.size };
}
