import { expect, it } from 'vitest';
import { createInstallationVerdictCache } from '../../src/auth/installationVerdictCache.js';

it('caps verdicts regardless of where they were loaded and discards expired rows', () => {
  let now = 100;
  const cache = createInstallationVerdictCache({ maxEntries: 2, ttlMs: () => 50, now: () => now });
  cache.set('shared-one', { valid: true });
  cache.set('database-one', { valid: true });
  cache.set('shared-two', { valid: true });
  expect(cache.get('shared-one')).toBeUndefined();
  expect(cache.get('database-one')).toEqual({ valid: true });
  expect(cache.get('shared-two')).toEqual({ valid: true });
  now = 150;
  expect(cache.get('database-one')).toBeUndefined();
  cache.set('new', { valid: true });
  expect(cache.get('shared-two')).toBeUndefined();
  cache.delete('new');
  expect(cache.get('new')).toBeUndefined();
});

it('does not insert verdicts when the local cache is disabled', () => {
  const cache = createInstallationVerdictCache({ maxEntries: 2, ttlMs: () => 0 });
  cache.set('shared-fixture', { valid: true });
  expect(cache.get('shared-fixture')).toBeUndefined();
});
