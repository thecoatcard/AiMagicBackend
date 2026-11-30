import { describe, expect, it } from 'vitest';
import {
  createLiveTicketStore, createMemoryTicketBackend, createRedisTicketBackend, hashLiveTicket,
} from '../../../src/gateway/live/liveTicketStore.js';

function setup() {
  let time = 1_000_000;
  const now = () => time;
  const backend = createMemoryTicketBackend({ now });
  const store = createLiveTicketStore({ backend, now });
  return { store, backend, advance: ms => { time += ms; } };
}

const binding = { handle: { sessionId: 's1', accountEmail: 'a@test.com', installationId: 'i1', product: 'web' } };

describe('live ticket store', () => {
  it('consumes a ticket exactly once and returns its binding', async () => {
    const { store } = setup();
    const { ticket } = await store.issue(binding, 30_000);
    expect(await store.consume(ticket)).toEqual(binding);
    expect(await store.consume(ticket)).toBeNull();
  });

  it('lets only one of two concurrent consumers win', async () => {
    const { store } = setup();
    const { ticket } = await store.issue(binding, 30_000);
    const results = await Promise.all([store.consume(ticket), store.consume(ticket), store.consume(ticket)]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('rejects an expired ticket', async () => {
    const { store, advance } = setup();
    const { ticket } = await store.issue(binding, 1000);
    advance(1001);
    expect(await store.consume(ticket)).toBeNull();
  });

  it('stores only a hash of the ticket', async () => {
    let stored;
    const backend = { set: async (key, value) => { stored = { key, value }; }, take: async () => null };
    const { ticket, ticketId } = await createLiveTicketStore({ backend }).issue(binding, 1000);
    expect(stored.key).toBe(hashLiveTicket(ticket));
    expect(ticketId).toBe(stored.key);
    expect(stored.key).not.toContain(ticket);
    expect(stored.value).not.toContain(ticket);
  });

  it('issues unpredictable distinct tickets and rejects junk input', async () => {
    const { store } = setup();
    const a = await store.issue(binding, 1000);
    const b = await store.issue(binding, 1000);
    expect(a.ticket).not.toBe(b.ticket);
    for (const junk of [undefined, null, '', 'short', 'x'.repeat(500), 42]) expect(await store.consume(junk)).toBeNull();
  });

  it('lets the creator discard an unused ticket, after which it cannot be consumed', async () => {
    const { store } = setup();
    const { ticket, ticketId } = await store.issue(binding, 1000);
    expect(await store.discard(ticketId)).toEqual(binding);
    expect(await store.consume(ticket)).toBeNull();
  });

  it('the redis backend uses SET PX and an atomic GETDEL under a prefixed key', async () => {
    const calls = [];
    const redis = {
      set: async (...args) => { calls.push(['set', ...args]); },
      getdel: async key => { calls.push(['getdel', key]); return JSON.stringify(binding); },
    };
    const store = createLiveTicketStore({ backend: createRedisTicketBackend(redis) });
    const { ticket, ticketId } = await store.issue(binding, 5000);
    expect(calls[0].slice(0, 1)).toEqual(['set']);
    expect(calls[0][1]).toBe(`gateway:live:ticket:v1:${ticketId}`);
    expect(calls[0].slice(3)).toEqual(['PX', 5000]);
    expect(await store.consume(ticket)).toEqual(binding);
    expect(calls[1]).toEqual(['getdel', `gateway:live:ticket:v1:${ticketId}`]);
  });
});
