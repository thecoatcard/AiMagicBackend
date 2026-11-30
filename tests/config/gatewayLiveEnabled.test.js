import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('dotenv/config', () => ({}));

async function load(value) {
  vi.resetModules();
  if (value === undefined) delete process.env.GATEWAY_LIVE_ENABLED;
  else process.env.GATEWAY_LIVE_ENABLED = value;
  return import('../../src/config.js');
}

afterEach(() => {
  delete process.env.GATEWAY_LIVE_ENABLED;
  delete process.env.LEGACY_QUERY_TOKEN_DISABLED;
});

describe('GATEWAY_LIVE_ENABLED', () => {
  it('is off by default', async () => {
    expect((await load(undefined)).config.gatewayLiveEnabled).toBe(false);
  });

  it('accepts true and false', async () => {
    expect((await load('true')).config.gatewayLiveEnabled).toBe(true);
    expect((await load('false')).config.gatewayLiveEnabled).toBe(false);
  });

  it.each(['1', 'yes', 'TRUE', ' true'])('fails fast on %j', async value => {
    await expect(load(value)).rejects.toThrow('GATEWAY_LIVE_ENABLED');
  });
});

describe('LEGACY_QUERY_TOKEN_DISABLED', () => {
  it('defaults to false and accepts true/false', async () => {
    vi.resetModules();
    delete process.env.LEGACY_QUERY_TOKEN_DISABLED;
    expect((await import('../../src/config.js')).config.legacyQueryTokenDisabled).toBe(false);

    vi.resetModules();
    process.env.LEGACY_QUERY_TOKEN_DISABLED = 'true';
    expect((await import('../../src/config.js')).config.legacyQueryTokenDisabled).toBe(true);

    vi.resetModules();
    process.env.LEGACY_QUERY_TOKEN_DISABLED = 'invalid';
    await expect(import('../../src/config.js')).rejects.toThrow('LEGACY_QUERY_TOKEN_DISABLED');
  });
});
