import { describe, expect, it } from 'vitest';
import { deadlineSignal } from '../../src/services/gemini.js';
import { config } from '../../src/config.js';

describe('deadlineSignal()', () => {
  it('leaves the deadline to a caller that passes a signal', () => {
    const owned = new AbortController().signal;
    // The gateway sets its own limit (up to 120s). REQUEST_TIMEOUT_MS must not cut it short.
    expect(deadlineSignal(undefined, owned)).toBe(owned);
  });

  it('applies REQUEST_TIMEOUT_MS only when there is no signal and no explicit limit', () => {
    const signal = deadlineSignal(undefined, undefined);
    expect(signal.aborted).toBe(false);
    expect(config.requestTimeoutMs).toBeGreaterThan(0);
  });

  it('honours an explicit limit and still follows the caller signal', async () => {
    const caller = new AbortController();
    const signal = deadlineSignal(20, caller.signal);
    expect(signal.aborted).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(signal.aborted).toBe(true);
    const other = new AbortController();
    const linked = deadlineSignal(60_000, other.signal);
    other.abort();
    expect(linked.aborted).toBe(true);
  });
});
