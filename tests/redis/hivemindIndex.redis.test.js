import { createHash } from 'node:crypto';
import Redis from 'ioredis';
import { describe, expect, it, vi } from 'vitest';

const url = process.env.TEST_HIVEMIND_INDEX_REDIS_URL;
vi.mock('../../src/config.js', () => ({ config: {
  hivemindRedisUrl: process.env.TEST_HIVEMIND_INDEX_REDIS_URL, hivemindTtlSecs: 120,
  hivemindTopK: 3, hivemindMaxSnippetLen: 500,
} }));
import { retrieveContext, storeContext, shutdownHivemind } from '../../src/services/hivemind.js';

describe.skipIf(!url)('per-account context index on disposable Redis', () => {
  it('caps index size, expires it, and reads only the requesting account', async () => {
    const endpoint = new URL(url);
    if (endpoint.protocol !== 'redis:' || endpoint.hostname !== '127.0.0.1' || !endpoint.port || endpoint.username || endpoint.password) {
      throw new Error('Use a dedicated loopback Redis fixture');
    }
    const reader = new Redis(endpoint.href, { connectTimeout: 1000, maxRetriesPerRequest: 0, retryStrategy: () => null });
    const account = 'indexed-fixture@example.test';
    const index = 'hm:v2:{' + createHash('sha256').update(account).digest('hex') + '}:index';
    try {
      for (let i = 0; i < 101; i++) {
        await expect(storeContext(account, 'account fixture ' + i, [1, 0])).resolves.toBe(true);
      }
      await expect(storeContext('different-fixture@example.test', 'unrelated fixture', [1, 0])).resolves.toBe(true);
      expect(await reader.zcard(index)).toBe(96);
      expect(await reader.ttl(index)).toBeGreaterThan(0);
      const contexts = await retrieveContext(account, [1, 0]);
      expect(contexts).toHaveLength(3);
      expect(contexts.every(text => text.startsWith('account fixture '))).toBe(true);
    } finally {
      reader.disconnect();
      await shutdownHivemind();
    }
  });
});
