import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from '../../../src/config.js';
import { applyFastPathSetting, startFastPathRefresh } from '../../../src/gateway/fast/fastPathFlag.js';

afterEach(() => { config.fastPathOverride = null; vi.useRealTimers(); });

describe('fast path flag', () => {
  it('follows the environment default until the owner chooses', () => {
    expect(config.fastPathFor('a@test.com')).toBe(false);
    applyFastPathSetting('1');
    expect(config.fastPathFor('a@test.com')).toBe(true);
    applyFastPathSetting('0');
    expect(config.fastPathFor('a@test.com')).toBe(false);
    applyFastPathSetting('');
    expect(config.fastPathOverride).toBeNull();
  });

  it('does not overwrite a newer local owner setting with the pending Redis read', async () => {
    vi.useFakeTimers();
    let resolveOld;
    const pending = new Promise((resolve) => { resolveOld = resolve; });
    const read = vi.fn().mockReturnValueOnce(pending).mockResolvedValue('0');
    const stop = startFastPathRefresh({ read });
    try {
      applyFastPathSetting('0');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(read).toHaveBeenCalledTimes(1);
      resolveOld('1');
      await vi.advanceTimersByTimeAsync(0);
      expect(config.fastPathOverride).toBe(false);
      read.mockResolvedValueOnce('1');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(read).toHaveBeenCalledTimes(2);
      expect(config.fastPathOverride).toBe(true);
    } finally {
      stop();
    }
  });

  it('does not apply a late read after stopping the watcher', async () => {
    let resolveRead;
    const pending = new Promise((resolve) => { resolveRead = resolve; });
    applyFastPathSetting('0');
    const stop = startFastPathRefresh({ read: () => pending });
    stop();
    resolveRead('1');
    await pending;
    expect(config.fastPathOverride).toBe(false);
  });

  it('reads the setting at start and every few seconds, and keeps the last value when a read fails', async () => {
    vi.useFakeTimers();
    const read = vi.fn().mockResolvedValueOnce('1').mockResolvedValueOnce('0').mockRejectedValue(new Error('down'));
    const stop = startFastPathRefresh({ read });
    await vi.advanceTimersByTimeAsync(0);
    expect(config.fastPathOverride).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(config.fastPathOverride).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(config.fastPathOverride).toBe(false);
    stop();
  });
});
