import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('ioredis', () => ({
  default: vi.fn().mockImplementation(function (url) {
    this.url = url;
    this.on = vi.fn();
    this.quit = vi.fn().mockResolvedValue(undefined);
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
});
