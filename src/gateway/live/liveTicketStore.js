import { createHash, randomBytes } from 'node:crypto';

const KEY_PREFIX = 'gateway:live:ticket:v1:';

export function hashLiveTicket(ticket) {
  return createHash('sha256').update(ticket).digest('hex');
}

/** In-memory backend for tests and single-node use. Time comes from the clock. */
export function createMemoryTicketBackend({ now = Date.now } = {}) {
  const entries = new Map();
  return {
    async set(key, value, ttlMs) {
      entries.set(key, { value, expiresAt: now() + ttlMs });
    },
    // Atomic: get and delete happen in one synchronous step.
    async take(key) {
      const entry = entries.get(key);
      entries.delete(key);
      return entry && entry.expiresAt > now() ? entry.value : null;
    },
    size: () => entries.size,
  };
}

/** Redis backend. Redis only ever sees the ticket hash and opaque IDs. */
export function createRedisTicketBackend(redis) {
  const active = typeof redis === 'function' ? redis : () => redis;
  const confirmedGeneration = client => {
    if (active() !== client) {
      throw Object.assign(new Error('Live ticket store changed during the operation'), { code: 'LIVE_TICKET_STORE_CHANGED' });
    }
  };
  return {
    async set(key, value, ttlMs) {
      const client = active();
      const result = await client.set(KEY_PREFIX + key, value, 'PX', ttlMs);
      confirmedGeneration(client);
      if (result !== 'OK') throw new Error('Live ticket issuance was not confirmed');
    },
    // GETDEL is atomic in the active store. Do not fall back to an old store
    // after rotation: a missing ticket requires a fresh session.
    async take(key) {
      const client = active();
      const value = await client.getdel(KEY_PREFIX + key);
      confirmedGeneration(client);
      return value;
    },
  };
}

/**
 * One-use upgrade tickets. The ticket is random and returned to the client
 * once. Only its SHA-256 hash is stored, with a TTL, together with the binding
 * (account, installation, product, session) and the session record.
 */
export function createLiveTicketStore({ backend, now = Date.now }) {
  return {
    async issue(record, ttlMs) {
      if (!Number.isSafeInteger(ttlMs) || ttlMs < 1) throw new TypeError('ttlMs must be positive');
      const ticket = randomBytes(32).toString('base64url');
      const ticketId = hashLiveTicket(ticket);
      await backend.set(ticketId, JSON.stringify(record), ttlMs);
      return { ticket, ticketId, expiresAt: now() + ttlMs };
    },

    /** Consumes a presented ticket exactly once. Returns the record or null. */
    async consume(ticket) {
      if (typeof ticket !== 'string' || ticket.length < 20 || ticket.length > 128) return null;
      return this.discard(hashLiveTicket(ticket));
    },

    /** Removes a ticket by hash. Whoever removes it first owns the session. */
    async discard(ticketId) {
      const raw = await backend.take(ticketId);
      if (!raw) return null;
      try { return JSON.parse(raw); } catch { return null; }
    },
  };
}
