import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { waitForStreamDrain, watchStreamDisconnect } from '../../src/routes/streamCancellation.js';

describe('watchStreamDisconnect()', () => {
  it('aborts on close and removes the finish listener', () => {
    const response = new EventEmitter();
    const onDisconnect = vi.fn();
    const signal = watchStreamDisconnect(response, onDisconnect);

    response.emit('close');

    expect(signal.aborted).toBe(true);
    expect(signal.reason).toMatchObject({ code: 'CLIENT_DISCONNECTED' });
    expect(onDisconnect).toHaveBeenCalledExactlyOnceWith(signal.reason);
    expect(response.listenerCount('finish')).toBe(0);
  });

  it('does not abort a finished response', () => {
    const response = new EventEmitter();
    const onDisconnect = vi.fn();
    const signal = watchStreamDisconnect(response, onDisconnect);

    response.emit('finish');
    response.emit('close');

    expect(signal.aborted).toBe(false);
    expect(onDisconnect).not.toHaveBeenCalled();
    expect(response.listenerCount('close')).toBe(0);
  });
});

describe('waitForStreamDrain()', () => {
  it('resolves on drain and removes its handler', async () => {
    const response = new EventEmitter();
    const signal = watchStreamDisconnect(response, vi.fn());
    const pending = waitForStreamDrain(response, signal, 1000);

    response.emit('drain');
    await pending;

    expect(response.listenerCount('drain')).toBe(0);
  });

  it('rejects immediately when the response closes before drain', async () => {
    const response = new EventEmitter();
    const signal = watchStreamDisconnect(response, vi.fn());
    const pending = waitForStreamDrain(response, signal, 10_000);

    response.emit('close');

    await expect(pending).rejects.toMatchObject({ code: 'CLIENT_DISCONNECTED' });
    expect(response.listenerCount('drain')).toBe(0);
  });

  it('times out a slow reader and removes its drain handler', async () => {
    vi.useFakeTimers();
    try {
      const response = new EventEmitter();
      const signal = watchStreamDisconnect(response, vi.fn());
      const pending = expect(waitForStreamDrain(response, signal, 25))
        .rejects.toMatchObject({ code: 'STREAM_DRAIN_TIMEOUT' });

      await vi.advanceTimersByTimeAsync(25);
      await pending;

      expect(response.listenerCount('drain')).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
