import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const redisMocks = vi.hoisted(() => ({ clients: [] }));

vi.mock('ioredis', () => ({
  default: vi.fn().mockImplementation(function (url, options) {
    this.url = url;
    this.options = options;
    this.on = vi.fn();
    this.quit = vi.fn().mockResolvedValue(undefined);
    redisMocks.clients.push(this);
  }),
}));
vi.mock('../../src/config.js', () => ({
  config: { redisUrls: ['redis://one:6379', 'redis://two:6379', 'redis://three:6379'] },
}));

describe('redis failover', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    redisMocks.clients.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('can fail over again after the cooldown, not only once', async () => {
    const { getActiveRedisUrl, switchToNextRedis } = await import('../../src/redis/client.js');
    expect(getActiveRedisUrl()).toBe('redis://one:6379');

    expect(await switchToNextRedis()).toBe(true);
    expect(getActiveRedisUrl()).toBe('redis://two:6379');

    vi.setSystemTime(new Date('2026-01-01T00:01:00Z'));
    expect(await switchToNextRedis()).toBe(true);
    expect(getActiveRedisUrl()).toBe('redis://three:6379');
  });

  it('skips a second switch inside the cooldown', async () => {
    const { getActiveRedisUrl, switchToNextRedis } = await import('../../src/redis/client.js');
    expect(await switchToNextRedis()).toBe(true);
    expect(await switchToNextRedis()).toBe(false);
    expect(getActiveRedisUrl()).toBe('redis://two:6379');
  });

  it('shares one switch between concurrent callers', async () => {
    const { getActiveRedisUrl, switchToNextRedis } = await import('../../src/redis/client.js');
    const results = await Promise.all([switchToNextRedis(), switchToNextRedis(), switchToNextRedis()]);
    expect(results).toEqual([true, true, true]);
    expect(getActiveRedisUrl()).toBe('redis://two:6379');
  });

  it('keeps retrying while failover is unavailable or cooling down', async () => {
    const { getRedis } = await import('../../src/redis/client.js');
    getRedis();
    const { retryStrategy } = redisMocks.clients[0].options;

    expect(retryStrategy(6)).toBeGreaterThan(0);
    expect(retryStrategy(7)).toBeGreaterThan(0);
  });

  it('redis clients are created with auto-pipelining', async () => {
    const { getRedis } = await import('../../src/redis/client.js');
    getRedis();
    expect(redisMocks.clients[0].options.enableAutoPipelining).toBe(true);
  });
});
