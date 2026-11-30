import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('dotenv/config', () => ({}));

async function load(value) {
  vi.resetModules();
  if (value === undefined) delete process.env.GATEWAY_HTTP_ENABLED;
  else process.env.GATEWAY_HTTP_ENABLED = value;
  return import('../../src/config.js');
}

afterEach(() => { delete process.env.GATEWAY_HTTP_ENABLED; });

describe('GATEWAY_HTTP_ENABLED', () => {
  it('is off by default', async () => {
    expect((await load(undefined)).config.gatewayHttpEnabled).toBe(false);
  });

  it('accepts true and false', async () => {
    expect((await load('true')).config.gatewayHttpEnabled).toBe(true);
    expect((await load('false')).config.gatewayHttpEnabled).toBe(false);
  });

  it.each(['1', 'yes', 'TRUE', ' true'])('fails fast on %j', async value => {
    await expect(load(value)).rejects.toThrow('GATEWAY_HTTP_ENABLED');
  });
});
