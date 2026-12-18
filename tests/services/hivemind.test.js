import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';

const fixturePrefix = email => `hm:v2:{${createHash('sha256').update(email).digest('hex')}}:`;
const fixtureEntry = (number, email = 'user@test.com') =>
  fixturePrefix(email) + 'entry:00000000-0000-4000-8000-' + String(number).padStart(12, '0');

// ── Mock ioredis ─────────────────────────────────────────────────────────────
const mockSet = vi.fn().mockResolvedValue(1);
const mockRange = vi.fn().mockResolvedValue([]);
const unexpectedScan = vi.fn();
const mockMget = vi.fn().mockResolvedValue([]);
const mockQuit = vi.fn().mockResolvedValue('OK');
const mockConnect = vi.fn().mockResolvedValue(undefined);
const mockOn = vi.fn();
const clients = [];

vi.mock('ioredis', () => {
  return {
    default: vi.fn().mockImplementation(function () {
      this.status = 'ready';
      this.eval = mockSet;
      clients.push(this);
      this.zrevrange = mockRange;
      this.scan = unexpectedScan;
      this.mget = mockMget;
      this.quit = mockQuit;
      this.connect = mockConnect;
      this.on = mockOn;
    }),
  };
});

vi.mock('../../src/config.js', () => ({
  config: {
    hivemindRedisUrl: 'redis://localhost:6380',
    hivemindTtlSecs: 14400,
    hivemindTopK: 3,
    hivemindEmbeddingModel: 'gemini-embedding-2-preview',
    hivemindMaxSnippetLen: 500,
  },
}));

// Import after mocks
const { isHivemindEnabled, storeContext, retrieveContext, buildContextPrefix, shutdownHivemind } = await import('../../src/services/hivemind.js');

describe('hivemind service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('isHivemindEnabled()', () => {
    it('should return true when HIVEMIND_REDIS_URL is set', () => {
      expect(isHivemindEnabled()).toBe(true);
    });
  });

  describe('storeContext()', () => {
    it('should store a vector entry with TTL in Redis', async () => {
      const vector = [0.1, 0.2, 0.3, 0.4];
      await expect(storeContext('user@test.com', 'hello world', vector)).resolves.toBe(true);

      expect(mockSet).toHaveBeenCalledTimes(1);
      const [, keyCount, key, index, payload, ttl, time, cap] = mockSet.mock.calls[0];
      expect(keyCount).toBe(2);
      expect(key.startsWith(fixturePrefix('user@test.com') + 'entry:')).toBe(true);
      expect(index).toBe(fixturePrefix('user@test.com') + 'index');
      expect(ttl).toBe(14400);
      expect(time).toBeGreaterThan(0);
      expect(cap).toBe(96);

      const parsed = JSON.parse(payload);
      expect(parsed.t).toBe('hello world');
      expect(parsed.v).toEqual([0.1, 0.2, 0.3, 0.4]);
      expect(parsed.ts).toBeGreaterThan(0);
    });

    it('does not save missing, sparse, or non-finite vectors', async () => {
      for (const vector of [undefined, [], new Array(2), [1, NaN], [1, Infinity]]) {
        await expect(storeContext('fixture@example.invalid', 'fixture', vector)).resolves.toBe(false);
      }
      expect(mockSet).not.toHaveBeenCalled();
    });

    it('only acknowledges writes confirmed by Redis', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        mockSet.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('fixture store offline'));
        for (let i = 0; i < 2; i++) {
          await expect(storeContext('fixture@example.invalid', 'fixture', [1, 2])).resolves.toBe(false);
        }
      } finally { warn.mockRestore(); }
    });

    it('should truncate long snippets', async () => {
      const longText = 'a'.repeat(1000);
      await storeContext('user@test.com', longText, [0.1]);

      const payload = JSON.parse(mockSet.mock.calls[0][4]);
      expect(payload.t.length).toBeLessThanOrEqual(501); // 500 + '…'
      expect(payload.t.endsWith('…')).toBe(true);
    });
  });

  describe('retrieveContext()', () => {
    it('reports verified hit and miss but not Redis errors or corrupt context', async () => {
      const retrievalShadow = { observe: vi.fn() };
      mockRange.mockResolvedValueOnce([]);
      await expect(retrieveContext('user@test.com', [1, 0], { retrievalShadow })).resolves.toEqual([]);
      mockRange.mockResolvedValueOnce([fixtureEntry(1)]);
      mockMget.mockResolvedValueOnce([JSON.stringify({ t: 'fixture-hit', v: [1, 0] })]);
      await expect(retrieveContext('user@test.com', [1, 0], { retrievalShadow })).resolves.toEqual(['fixture-hit']);
      mockRange.mockResolvedValueOnce([fixtureEntry(1)]);
      mockMget.mockResolvedValueOnce(['invalid json']);
      await expect(retrieveContext('user@test.com', [1, 0], { retrievalShadow })).resolves.toEqual([]);
      mockRange.mockRejectedValueOnce(new Error('Redis unavailable'));
      await expect(retrieveContext('user@test.com', [1, 0], { retrievalShadow })).resolves.toEqual([]);
      expect(retrievalShadow.observe.mock.calls).toEqual([['retrieval_miss'], ['retrieval_hit']]);
    });


    it('should return empty array when no entries exist', async () => {
      mockRange.mockResolvedValueOnce([]);
      const result = await retrieveContext('user@test.com', [0.1, 0.2]);
      expect(result).toEqual([]);
    });

    it('should return top-K snippets sorted by cosine similarity', async () => {
      // Simulate 3 stored entries
      mockRange.mockResolvedValueOnce([fixtureEntry(1), fixtureEntry(2), fixtureEntry(3)]);
      mockMget.mockResolvedValueOnce([
        JSON.stringify({ t: 'highly relevant', v: [1, 0, 0], ts: Date.now() }),
        JSON.stringify({ t: 'somewhat relevant', v: [0.7, 0.7, 0], ts: Date.now() }),
        JSON.stringify({ t: 'not relevant', v: [0, 0, 1], ts: Date.now() }),
      ]);

      const queryVector = [1, 0, 0]; // Most similar to first entry
      const result = await retrieveContext('user@test.com', queryVector);

      expect(result.length).toBeGreaterThan(0);
      expect(result[0]).toBe('highly relevant');
    });

    it('should filter out low-similarity results (< 0.3)', async () => {
      mockRange.mockResolvedValueOnce([fixtureEntry(1)]);
      mockMget.mockResolvedValueOnce([
        JSON.stringify({ t: 'orthogonal', v: [0, 1, 0], ts: Date.now() }),
      ]);

      const queryVector = [1, 0, 0]; // Orthogonal = cosine 0
      const result = await retrieveContext('user@test.com', queryVector);
      expect(result).toEqual([]);
    });

    it('should skip corrupt JSON entries gracefully', async () => {
      mockRange.mockResolvedValueOnce([fixtureEntry(1), fixtureEntry(2)]);
      mockMget.mockResolvedValueOnce([
        'not valid json',
        JSON.stringify({ t: 'valid entry', v: [1, 0], ts: Date.now() }),
      ]);

      const result = await retrieveContext('user@test.com', [1, 0]);
      expect(result.length).toBe(1);
      expect(result[0]).toBe('valid entry');
    });

    it('reads only the bounded account index and ignores entries from a different scope', async () => {
      const own = fixtureEntry(1);
      const other = fixtureEntry(2, 'other@example.test');
      mockRange.mockResolvedValueOnce([other, own]);
      mockMget.mockResolvedValueOnce([JSON.stringify({ t: 'fixture match', v: [1, 0] })]);
      await expect(retrieveContext('user@test.com', [1, 0])).resolves.toEqual(['fixture match']);
      expect(mockRange).toHaveBeenCalledExactlyOnceWith(fixturePrefix('user@test.com') + 'index', 0, 95);
      expect(mockMget).toHaveBeenCalledExactlyOnceWith(own);
      expect(unexpectedScan).not.toHaveBeenCalled();
    });

    it('should handle Redis errors gracefully', async () => {
      mockRange.mockRejectedValueOnce(new Error('Redis down'));
      const result = await retrieveContext('user@test.com', [0.1]);
      expect(result).toEqual([]);
    });
  });

  describe('buildContextPrefix()', () => {
    it('should return null for empty snippets', () => {
      expect(buildContextPrefix([])).toBeNull();
      expect(buildContextPrefix(null)).toBeNull();
    });

    it('should build a numbered context string', () => {
      const result = buildContextPrefix(['snippet one', 'snippet two']);
      expect(result).toContain('[1] snippet one');
      expect(result).toContain('[2] snippet two');
      expect(result).toContain('Relevant prior context');
    });
  });

  it('recreates an ended connection after the backoff window without opening one per call', async () => {
    vi.resetModules();
    const { storeContext: store, shutdownHivemind: close } = await import('../../src/services/hivemind.js');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      await expect(store('fixture@example.invalid', 'first', [1, 2])).resolves.toBe(true);
      clients.at(-1).status = 'end';
      const count = clients.length;
      await expect(store('fixture@example.invalid', 'during cooldown', [1, 2])).resolves.toBe(false);
      expect(clients).toHaveLength(count);
      clock.mockReturnValue(1_005_001);
      await expect(store('fixture@example.invalid', 'after cooldown', [1, 2])).resolves.toBe(true);
      expect(clients).toHaveLength(count + 1);
    } finally {
      await close();
      clock.mockRestore();
    }
  });

  describe('shutdownHivemind()', () => {
    it('should quit the Redis client', async () => {
      await shutdownHivemind();
      expect(mockQuit).toHaveBeenCalledOnce();
      const count = clients.length;
      await expect(storeContext('fixture@example.invalid', 'after shutdown', [1, 2])).resolves.toBe(false);
      expect(clients).toHaveLength(count);
    });
  });
});
