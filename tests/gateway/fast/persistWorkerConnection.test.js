import { describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ duplicate: null }));

vi.mock('../../../src/redis/client.js', () => ({
  getRedis: () => ({ duplicate: (...args) => state.duplicate(...args) }),
}));

const { startFastPersistWorker } = await import('../../../src/gateway/fast/persistWorker.js');

describe('persist worker connection', () => {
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
});
