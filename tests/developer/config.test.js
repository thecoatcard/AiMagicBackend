import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('dotenv/config', () => ({}));

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('DEVELOPER_API_ENABLED', undefined);
  vi.stubEnv('DEVELOPER_API_PUBLIC', undefined);
  vi.stubEnv('DEVELOPER_KEY_PEPPER', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

it('developer API is off by default', async () => {
  const { config } = await import('../../src/config.js');

  expect(config.developerApiEnabled).toBe(false);
  expect(config.developerApiPublic).toBe(false);
  expect(config.developerKeyPepper).toBeNull();
});

it.each([undefined, 'x'.repeat(31)])(
  'startup refuses an enabled API without a 32-character pepper (%s)',
  async pepper => {
    vi.stubEnv('DEVELOPER_API_ENABLED', 'true');
    vi.stubEnv('DEVELOPER_KEY_PEPPER', pepper);

    await expect(import('../../src/config.js')).rejects.toThrow(/DEVELOPER_KEY_PEPPER.*32/);
  },
);

it('accepts a 32-character pepper and enables both flags', async () => {
  const pepper = 'x'.repeat(32);
  vi.stubEnv('DEVELOPER_API_ENABLED', 'true');
  vi.stubEnv('DEVELOPER_API_PUBLIC', 'true');
  vi.stubEnv('DEVELOPER_KEY_PEPPER', pepper);

  const { config } = await import('../../src/config.js');
  expect(config.developerApiEnabled).toBe(true);
  expect(config.developerApiPublic).toBe(true);
  expect(config.developerKeyPepper).toBe(pepper);
});

it('limits match the documented placeholders', async () => {
  const {
    KEY_REQUESTS_PER_MINUTE,
    ACCOUNT_LIMITS,
    MAX_ACTIVE_KEYS,
    USAGE_MAX_RANGE_DAYS,
  } = await import('../../src/developer/limits.js');

  expect(KEY_REQUESTS_PER_MINUTE).toBe(60);
  expect(ACCOUNT_LIMITS).toEqual({ requests: 600, tokens: 2_000_000, concurrent: 4 });
  expect(MAX_ACTIVE_KEYS).toBe(10);
  expect(USAGE_MAX_RANGE_DAYS).toBe(31);
});
