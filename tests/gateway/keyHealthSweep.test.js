import { describe, expect, it, vi } from 'vitest';
import { sweepGatewayKeyHealth } from '../../src/gateway/keyHealthSweep.js';
import { classifyProviderError } from '../../src/gateway/providerErrors.js';

const reply = (status, body = {}) => ({ ok: status < 300, status, json: async () => body });

function run(statusByKey) {
  const quarantine = vi.fn().mockResolvedValue(true);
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

  it('keeps keys on 429, 5xx and network errors', async () => {
    const { counts, quarantine } = await run({
      busy: { status: 429 }, down: { status: 503 }, offline: new Error('fetch failed'),
    });
    expect(counts).toEqual({ checked: 3, healthy: 0, quarantined: 0, skipped: 3 });
    expect(quarantine).not.toHaveBeenCalled();
  });

  it('treats a provider 401 as an invalid key', () => {
    expect(classifyProviderError(401, null)).toBe('KEY_INVALID');
  });
});
