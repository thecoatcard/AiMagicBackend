import { createHash, randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { describe, expect, it, vi } from 'vitest';
const url = process.env.TEST_HIVEMIND_INDEX_REDIS_URL;
vi.mock('../../src/config.js', () => ({ config: { hivemindRedisUrl: process.env.TEST_HIVEMIND_INDEX_REDIS_URL, hivemindTtlSecs: 120 } }));
import { retrieveContext, storeContext, shutdownHivemind } from '../../src/services/hivemind.js';

describe.skipIf(!url)('retired legacy context on disposable Redis', () => {
  it('leaves pre-existing synthetic email-keyed data untouched and inaccessible even when the email is reused', async () => {
    const endpoint = new URL(url);
    if (endpoint.protocol !== 'redis:' || endpoint.hostname !== '127.0.0.1' || !endpoint.port || endpoint.username || endpoint.password) {
      throw new Error('Use a dedicated loopback Redis fixture');
    }
    const reader = new Redis(endpoint.href, { connectTimeout:1000,maxRetriesPerRequest:0,retryStrategy:()=>null });
    const email = `legacy-${randomUUID()}@example.invalid`;
    const prefix = 'hm:v2:{' + createHash('sha256').update(email).digest('hex') + '}:';
    const index = prefix+'index', entry = prefix+'entry:'+randomUUID();
    const payload = JSON.stringify({t:'private retired fixture',v:[1,0],ts:Date.now()});
    try {
      await reader.set(entry,payload,'EX',120);
      await reader.zadd(index,Date.now(),entry);
      await reader.expire(index,120);
      expect(await retrieveContext(email,[1,0])).toEqual([]);
      expect(await storeContext(email,'new owner fixture',[1,0])).toBe(false);
      expect(await reader.zrange(index,0,-1)).toEqual([entry]);
      expect(await reader.get(entry)).toBe(payload);
      expect(await reader.ttl(entry)).toBeGreaterThan(0);
    } finally { await reader.del(index,entry);reader.disconnect();await shutdownHivemind(); }
  });
});
