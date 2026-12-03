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
