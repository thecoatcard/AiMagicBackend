import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/config.js', () => ({
  config: { developerKeyPepper: 'developer API unit test pepper' },
}));

import { generateApiKey, hashApiKey, looksLikeApiKey } from '../../src/developer/apiKeys.js';

describe('developer API key material', () => {
  it('generates keys with the prefix and base62 length', () => {
    const key = generateApiKey();
    expect(key).toMatch(/^aim_live_[0-9A-Za-z]{43}$/);
    expect(looksLikeApiKey(key)).toBe(true);
    expect(looksLikeApiKey('aim_live_short')).toBe(false);
    expect(looksLikeApiKey(key + '-')).toBe(false);
    expect(looksLikeApiKey({ toString: () => key })).toBe(false);
  });

  it('generates different keys', () => {
    expect(generateApiKey()).not.toBe(generateApiKey());
  });

  it('produces a stable SHA-256 HMAC in hex for a given pepper', () => {
    const key = 'The quick brown fox jumps over the lazy dog';
    const expected = 'f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8';
    expect(hashApiKey(key, 'key')).toBe(expected);
    expect(hashApiKey(key, 'another pepper')).not.toBe(expected);
    expect(hashApiKey(key)).toBe(hashApiKey(key, 'developer API unit test pepper'));
  });
});
