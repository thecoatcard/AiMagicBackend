import { EventEmitter } from 'node:events';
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

    expect(state.duplicate).toHaveBeenCalledWith({ enableAutoPipelining: false });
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
    expect(newClient.duplicate).toHaveBeenCalledWith({ enableAutoPipelining: false });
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
});
