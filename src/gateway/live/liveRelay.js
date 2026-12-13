import { WebSocketServer } from 'ws';
import {
  LIVE_CONNECT_PATH, LIVE_HARD_MAX_PAYLOAD_BYTES, LIVE_SUBPROTOCOL, LIVE_TICKET_PREFIX,
} from './liveConstants.js';
import { runLiveSession } from './liveSession.js';

const STATUS_TEXT = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 503: 'Service Unavailable' };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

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
}) {
  const sessions = new Map();
  let draining = false;
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: LIVE_HARD_MAX_PAYLOAD_BYTES,
    perMessageDeflate: false,
    handleProtocols: protocols => (protocols.has(LIVE_SUBPROTOCOL) ? LIVE_SUBPROTOCOL : false),
  });

  async function cancelConsumed(record, reason) {
    await durability.finalize(record.handle, { status: 'CANCELLED', reason, usage: null })
      .catch(error => log('live_ticket_finalize_failed', { session_id: record.handle.sessionId, error: error?.message }));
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

    let record;
    try { record = await ticketStore.consume(ticket); } catch { return reject(socket, 503); }
    if (!record?.handle) return reject(socket, 401);
    deps.onConsumed?.(record.handle.sessionId);

    // The ticket is spent. From here every path must start or finalize the session.
    if (!(record.ticketExpiresAt > deps.now())) {
      reject(socket, 401);
      return cancelConsumed(record, 'ticket_expired');
    }
    if (!(record.authExpiresAt > deps.now())) {
      reject(socket, 401);
      return cancelConsumed(record, 'ticket_auth_expired');
    }
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    const isCoatcard = record.handle.operation === 'coatcard_live';
    if (bearer) {
      // Optional second proof. A different installation's token is refused.
      const auth = await deps.validateAccessToken(bearer).catch(() => null);
      const { handle } = record;
      if (!auth?.valid || auth.email?.toLowerCase() !== handle.accountEmail ||
          auth.installationId !== handle.installationId || auth.product !== handle.product) {
        reject(socket, 403);
        return cancelConsumed(record, 'binding_mismatch');
      }
    }
    if (isCoatcard && !(await deps.authorizeCoatcard?.(record.handle).catch(() => false))) {
      reject(socket, 403);
      return cancelConsumed(record, 'coatcard_grant_revoked');
    }
    if (draining) {
      reject(socket, 503);
      return cancelConsumed(record, 'drained');
    }
    if (socket.destroyed || !socket.readable || !socket.writable) {
      socket.destroy(); // A half-open HTTP upgrade can otherwise hold server.close() indefinitely.
      return cancelConsumed(record, 'upgrade_disconnected');
    }
    if (Math.min(record.ticketExpiresAt, record.authExpiresAt) <= deps.now()) {
      reject(socket, 401);
      return cancelConsumed(record, 'ticket_expired');
    }
    // With no async verifyClient hook, ws either hands off synchronously or rejects
    // the upgrade. In the latter case no session exists to release the spent ticket.
    let accepted = false;
    try {
      wss.handleUpgrade(req, socket, head, ws => {
        start(ws, record);
        accepted = true;
      });
    } catch {
      socket.destroy();
    }
    if (!accepted) return cancelConsumed(record, 'upgrade_failed');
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
    const active = [...sessions.values()];
    active.forEach(session => session.notifyDraining());
    if (graceMs > 0 && active.length > 0) {
      await Promise.race([Promise.allSettled(active.map(session => session.done)), sleep(graceMs)]);
    }
    await Promise.allSettled([...sessions.values()].map(session => session.drain()));
    await Promise.allSettled(active.map(session => session.done));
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

  return { drain, close, terminateSession, isDraining: () => draining, activeCount: () => sessions.size };
}
