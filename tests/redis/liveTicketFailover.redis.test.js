import Redis from 'ioredis';
import { describe, expect, it } from 'vitest';
import { createLiveTicketStore, createRedisTicketBackend } from '../../src/gateway/live/liveTicketStore.js';

const urls = [process.env.TEST_LIVE_TICKET_REDIS_A, process.env.TEST_LIVE_TICKET_REDIS_B];
function dedicatedLoopback(value) {
  const url = new URL(value);
  if (url.protocol !== 'redis:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password) {
    throw new Error('Use disposable Redis fixtures on two dedicated loopback ports');
  }
  return url;
}

describe.skipIf(urls.some(value => !value))('Live ticket rotation with isolated Redis instances', () => {
  it('issues new single-use tickets on the replacement without using the retired instance', async () => {
    const [first, second] = urls.map(dedicatedLoopback);
    expect(first.port).not.toBe(second.port);
    const opts = { connectTimeout: 1000, maxRetriesPerRequest: 0, retryStrategy: () => null };
    const a = new Redis(first.href, opts);
    const b = new Redis(second.href, opts);
    try {
      await Promise.all([a.ping(), b.ping()]);
      let active = a;
      const store = createLiveTicketStore({ backend: createRedisTicketBackend(() => active) });
      const binding = { sessionId: 'fixture-session', accountEmail: 'fixture@example.test', product: 'coatcard' };
      const retired = await store.issue(binding, 10_000);
      active = b;
      a.disconnect();
      expect(await store.consume(retired.ticket)).toBeNull();
      const fresh = await store.issue(binding, 10_000);
      expect(await store.consume(fresh.ticket)).toEqual(binding);
      expect(await store.consume(fresh.ticket)).toBeNull();
    } finally {
      a.disconnect();
      b.disconnect();
    }
  });
});
