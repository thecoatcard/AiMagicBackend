import { EventEmitter } from 'node:events';
import Redis from 'ioredis';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ duplicate: null, source: null, events: null }));

vi.mock('../../../src/redis/client.js', async () => {
  const { EventEmitter: Emitter } = await import('node:events');
  state.events = new Emitter();
  return {
    getRedis: () => state.source ?? { duplicate: (...args) => state.duplicate(...args) },
    redisEvents: state.events,
  };
});

const { startFastPersistWorker } = await import('../../../src/gateway/fast/persistWorker.js');
const { PERSIST_STREAM } = await import('../../../src/gateway/fast/fastStore.js');

// A connection whose blocking read waits until it is disconnected, like ioredis does.
function blockingConnection() {
  const pending = new Set();
  const block = () => new Promise((_, reject) => { pending.add(reject); });
  return {
    xgroup: vi.fn(async () => 'OK'),
    xautoclaim: vi.fn(async () => ['0-0', []]),
    xreadgroup: vi.fn(block),
    disconnect: vi.fn(() => {
      for (const reject of pending) reject(new Error('Connection is closed.'));
      pending.clear();
    }),
  };
}

// Drain startup reads, then let the test release one bounded blocking read at a time.
function pacedConnection() {
  const redis = blockingConnection();
  let read;
  redis.xreadgroup.mockImplementation((...args) => {
    if (args.at(-1) === '0') return Promise.resolve([]);
    return new Promise((resolve, reject) => { read = { resolve, reject }; });
  });
  redis.disconnect.mockImplementation(() => {
    read?.reject(new Error('Connection is closed.'));
    read = undefined;
  });
  redis.releaseRead = () => { read?.resolve([]); read = undefined; };
  const chain = { xack: vi.fn(() => chain), xdel: vi.fn(() => chain), exec: vi.fn(async () => []) };
  redis.multi = vi.fn(() => chain);
  redis.chain = chain;
  return redis;
}

const nextPass = async redis => {
  await vi.advanceTimersByTimeAsync(31_000);
  redis.releaseRead();
  await vi.advanceTimersByTimeAsync(0);
};

describe('persist worker connection', () => {
  afterEach(() => {
    state.source = null;
    vi.useRealTimers();
  });

  it('opens its blocking connection with auto-pipelining disabled', async () => {
    let rejectPending;
    const connection = {
      xgroup: vi.fn(() => new Promise((_, reject) => { rejectPending = reject; })),
      disconnect: vi.fn(() => rejectPending?.(new Error('closed'))),
    };
    state.duplicate = vi.fn(() => connection);

    const stop = startFastPersistWorker({ log: { warn: vi.fn() } });
    await Promise.resolve();
    await stop();

    expect(state.duplicate).toHaveBeenCalledWith({
      enableAutoPipelining: false, reconnectOnError: null, retryStrategy: null,
    });
  });

  it('moves to the new Redis after a failover even when the old one stays healthy', async () => {
    vi.useFakeTimers();
    const oldConnection = blockingConnection();
    const newConnection = blockingConnection();
    const oldClient = { duplicate: vi.fn(() => oldConnection) };
    const newClient = { duplicate: vi.fn(() => newConnection) };
    state.source = oldClient;

    const stop = startFastPersistWorker({ log: { warn: vi.fn() } });
    await vi.advanceTimersByTimeAsync(0);
    expect(oldConnection.xreadgroup).toHaveBeenCalled();

    // The shared client switches; the old instance never errors on its own.
    state.source = newClient;
    state.events.emit('failover', { url: 'redis://second', index: 1 });
    await vi.advanceTimersByTimeAsync(2_000);

    expect(oldConnection.disconnect).toHaveBeenCalled();
    expect(newClient.duplicate).toHaveBeenCalledWith(expect.objectContaining({ enableAutoPipelining: false }));
    expect(newConnection.xreadgroup).toHaveBeenCalled();

    await stop();
  });

  it('continues bounded reclaim past a protected prefix, does not advance on claim error, and starts a new sweep', async () => {
    vi.useFakeTimers();
    const redis = pacedConnection();
    const trailing = { request_id: 'synthetic-trailing' };
    redis.xautoclaim.mockResolvedValueOnce(['41-0', []])
      .mockRejectedValueOnce(new Error('synthetic temporary claim failure'))
      .mockResolvedValueOnce(['0-0', [['vanished-0', null], ['42-0', ['job', JSON.stringify(trailing)]]], ['removed-0']]);
    state.source = { duplicate: vi.fn(() => redis) };
    const persistMany = vi.fn(async () => {});
    const log = { warn: vi.fn() };
    const stop = startFastPersistWorker({ log, persistMany });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(redis.xautoclaim.mock.calls.map(args => args[4])).toEqual(['0-0']);
      expect(persistMany).not.toHaveBeenCalled();
      await nextPass(redis);
      expect(persistMany).not.toHaveBeenCalled();
      expect(log.warn).toHaveBeenCalledExactlyOnceWith('[gateway] persist reclaim failed; retrying later');
      await nextPass(redis);
      expect(persistMany).toHaveBeenCalledExactlyOnceWith([trailing], { log });
      expect(redis.chain.xack).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'gateway-persist', '42-0');
      expect(redis.chain.xdel).toHaveBeenCalledExactlyOnceWith(expect.any(String), '42-0');
      await nextPass(redis);
      expect(redis.xautoclaim.mock.calls.map(args => args[4])).toEqual(['0-0', '41-0', '41-0', '0-0']);
      expect(state.source.duplicate).toHaveBeenCalledOnce();
    } finally { await stop(); }
  });

  it('does not carry a reclaim cursor over to a new Redis connection after failover', async () => {
    vi.useFakeTimers();
    const first = pacedConnection();
    const second = pacedConnection();
    first.xautoclaim.mockResolvedValueOnce(['41-0', []]);
    state.source = { duplicate: vi.fn(() => first) };
    const stop = startFastPersistWorker({ log: { warn: vi.fn() } });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(first.xautoclaim).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(31_000);
      state.source = { duplicate: vi.fn(() => second) };
      state.events.emit('failover');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(first.disconnect).toHaveBeenCalled();
      expect(second.xautoclaim.mock.calls.map(args => args[4])).toEqual(['0-0']);
    } finally { await stop(); }
  });

  it('does not start another blocking read when stopped during a failed claim', async () => {
    const redis = pacedConnection();
    let failClaim;
    redis.xautoclaim.mockImplementation(() => new Promise((_, reject) => { failClaim = reject; }));
    const disconnect = redis.disconnect.getMockImplementation();
    redis.disconnect.mockImplementation(() => { disconnect(); failClaim?.(new Error('Connection is closed.')); });
    state.source = { duplicate: vi.fn(() => redis) };
    const stop = startFastPersistWorker({ log: { warn: vi.fn() } });
    await vi.waitFor(() => expect(failClaim).toBeTypeOf('function'));
    await stop();
    expect(redis.xreadgroup.mock.calls.map(args => args.at(-1))).toEqual(['0']);
  });

  it('stops listening for failovers once stopped', async () => {
    const connection = blockingConnection();
    state.source = { duplicate: vi.fn(() => connection) };
    const before = state.events.listenerCount('failover');

    const stop = startFastPersistWorker({ log: { warn: vi.fn() } });
    expect(state.events.listenerCount('failover')).toBe(before + 1);
    await stop();

    expect(state.events.listenerCount('failover')).toBe(before);
  });

  it.skipIf(!process.env.GATEWAY_TEST_REDIS_URL)('restarts on an existing group without reconnecting or stranding a read', async () => {
    const url = new URL('/15', process.env.GATEWAY_TEST_REDIS_URL);
    if (url.protocol !== 'redis:' || url.hostname !== '127.0.0.1' || !url.port) {
      throw new Error('Use a dedicated loopback Redis fixture with an explicit port');
    }
    const onError = vi.fn(() => true);
    const client = new Redis(url.href, { reconnectOnError: onError, retryStrategy: () => 2000 });
    let stop;
    let created = false;
    try {
      if (await client.exists(PERSIST_STREAM)) throw new Error('Redis fixture DB 15 must have an unused persist stream');
      await client.xgroup('CREATE', PERSIST_STREAM, 'gateway-persist', '0', 'MKSTREAM');
      created = true;
      let read;
      state.source = { duplicate(options) {
        const connection = client.duplicate(options);
        read = vi.spyOn(connection, 'xreadgroup');
        return connection;
      } };
      stop = startFastPersistWorker({ log: { warn: vi.fn() } });
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
      expect(onError).not.toHaveBeenCalled();
    } finally {
      await stop?.();
      if (created) await client.del(PERSIST_STREAM);
      client.disconnect();
    }
  });
});
