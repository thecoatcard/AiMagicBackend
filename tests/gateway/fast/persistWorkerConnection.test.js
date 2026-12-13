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
