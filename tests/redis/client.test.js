import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const redisMocks = vi.hoisted(() => ({ clients: [], outcomes: new Map() }));

vi.mock('ioredis', () => ({
  default: vi.fn().mockImplementation(function (url, options) {
    this.url = url;
    this.options = options;
    this.on = vi.fn();
    this.status = options.lazyConnect ? 'wait' : 'ready';
    this.connect = vi.fn(async () => { this.status = 'ready'; });
    this.ping = vi.fn(() => redisMocks.outcomes.get(url)?.() ?? Promise.resolve('PONG'));
    this.disconnect = vi.fn();
    this.quit = vi.fn().mockResolvedValue(undefined);
    redisMocks.clients.push(this);
  }),
}));
vi.mock('../../src/config.js', () => ({
  config: { redisUrls: ['redis://one:6379', 'redis://two:6379', 'redis://three:6379'] },
}));

describe('shared Redis primary', () => {
  beforeEach(() => {
    vi.resetModules();
    redisMocks.clients.length = 0;
    redisMocks.outcomes.clear();
  });

  afterEach(() => vi.restoreAllMocks());

  it('never promotes an independently configured backup, even after repeated transport failures', async () => {
    const { getRedis, getActiveRedisUrl, switchToNextRedis, redisEvents } = await import('../../src/redis/client.js');
    const current = getRedis();
    const switched = vi.fn();
    redisEvents.on('failover', switched);
    expect(await Promise.all([switchToNextRedis(), switchToNextRedis()])).toEqual([false, false]);
    expect(current.options.retryStrategy(6)).toBeGreaterThan(0);
    expect(current.options.retryStrategy(20)).toBeGreaterThan(0);
    expect(getRedis()).toBe(current);
    expect(getActiveRedisUrl()).toBe('redis://one:6379');
    expect(redisMocks.clients.map(row => row.url)).toEqual(['redis://one:6379']);
    expect(switched).not.toHaveBeenCalled();
  });

  it('reconnects on a managed replica becoming read-only without resending the failed command', async () => {
    const { getRedis } = await import('../../src/redis/client.js');
    const reconnect = getRedis().options.reconnectOnError;
    expect(reconnect(new Error('READONLY not primary'))).toBe(true);
    expect(reconnect(new Error('MASTERDOWN not available'))).toBe(true);
    expect(reconnect(new Error('ERR rejected fixture'))).toBe(false);
  });

  it('redis clients are created with auto-pipelining', async () => {
    const { getRedis } = await import('../../src/redis/client.js');
    getRedis();
    expect(redisMocks.clients[0].options.enableAutoPipelining).toBe(true);
  });
});
