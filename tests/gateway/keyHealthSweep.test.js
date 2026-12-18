import { describe, expect, it, vi } from 'vitest';
import { sweepGatewayKeyHealth, startGatewayKeyHealthSweep } from '../../src/gateway/keyHealthSweep.js';
import { classifyProviderError } from '../../src/gateway/providerErrors.js';

const reply = (status, body = {}) => ({ ok: status < 300, status, json: async () => body });

function run(statusByKey, quarantine = vi.fn().mockResolvedValue(true)) {
  return sweepGatewayKeyHealth({
    listIds: async () => Object.keys(statusByKey),
    getMaterial: async id => `key-${id}`,
    quarantine,
    fetchImpl: async (_url, { headers }) => {
      const id = headers['x-goog-api-key'].slice(4);
      const value = statusByKey[id];
      if (value instanceof Error) throw value;
      return reply(value.status, value.body);
    },
  }).then(counts => ({ counts, quarantine }));
}

describe('startGatewayKeyHealthSweep', () => {
  it('does not overlap a slow sweep and stops waiting after the drain bound', async () => {
    vi.useFakeTimers();
    try {
      let complete;
      const sweep = vi.fn(() => new Promise(resolve => { complete = resolve; }));
      const report = vi.fn();
      const stop = startGatewayKeyHealthSweep({ everyMs: 10, drainMs: 20, sweep, onReport: report });
      await vi.advanceTimersByTimeAsync(35);
      expect(sweep).toHaveBeenCalledOnce();
      const ended = stop();
      expect(sweep.mock.calls[0][0].signal.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(20);
      await expect(ended).resolves.toBeUndefined();
      complete({ healthy: 1 });
      await vi.advanceTimersByTimeAsync(50);
      expect(sweep).toHaveBeenCalledOnce();
      expect(report).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
});

describe('sweepGatewayKeyHealth', () => {
  it('quarantines dead keys only', async () => {
    const { counts, quarantine } = await run({
      ok: { status: 200 },
      leaked: { status: 403, body: { error: { message: 'Your API key was reported as leaked.' } } },
      invalid: { status: 400, body: { error: { message: 'API key not valid. Please pass a valid API key.' } } },
      disabled: { status: 401, body: { error: { message: 'The bound service account is deleted or disabled.' } } },
    });
    expect(counts).toEqual({ checked: 4, healthy: 1, quarantined: 3, skipped: 0 });
    expect(quarantine.mock.calls.map(call => call[0]).sort()).toEqual(['disabled', 'invalid', 'leaked']);
  });

  it('does not count a no-op quarantine as a changed record', async () => {
    const quarantine = vi.fn().mockResolvedValue(false);
    const { counts } = await run({ changedElsewhere: { status: 401 } }, quarantine);
    expect(quarantine).toHaveBeenCalledOnce();
    expect(counts).toEqual({ checked: 1, healthy: 0, quarantined: 0, skipped: 1 });
  });

  it('keeps keys on 429, 5xx and network errors', async () => {
    const { counts, quarantine } = await run({
      busy: { status: 429 }, down: { status: 503 }, offline: new Error('fetch failed'),
    });
    expect(counts).toEqual({ checked: 3, healthy: 0, quarantined: 0, skipped: 3 });
    expect(quarantine).not.toHaveBeenCalled();
  });

  it('does not act on a result arriving after cancellation', async () => {
    const controller = new AbortController();
    const quarantine = vi.fn();
    await sweepGatewayKeyHealth({
      listIds: async () => ['fixture-credential'],
      getMaterial: async () => 'fixture-key',
      fetchImpl: async (_url, options) => {
        controller.abort();
        expect(options.signal.aborted).toBe(true);
        return reply(401);
      },
      quarantine,
      signal: controller.signal,
    });
    expect(quarantine).not.toHaveBeenCalled();
  });

  it('treats a provider 401 as an invalid key', () => {
    expect(classifyProviderError(401, null)).toBe('KEY_INVALID');
  });
});
