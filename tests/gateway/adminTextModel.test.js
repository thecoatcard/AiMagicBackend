import { describe, expect, it } from 'vitest';
import { resolveAdminTextModel, resolveAdminTextModels } from '../../src/gateway/adminTextModel.js';

const DEFAULT = 'gemini-3.5-flash-lite';
const resolve = getActive => resolveAdminTextModel(DEFAULT, { getActive });

describe('resolveAdminTextModel', () => {
  it('keeps the ordered active text fallback chain', async () => {
    await expect(resolveAdminTextModels(DEFAULT, { getActive: async () => ['gemini-3.5-flash-lite', 'gemini-3-flash-live', 'gemini-2.5-flash', 'gemini-2.5-flash'] }))
      .resolves.toEqual(['gemini-3.5-flash-lite', 'gemini-2.5-flash']);
  });
  it('uses the first active admin model (Primary)', async () => {
    await expect(resolve(async () => ['gemini-3.1-flash-lite-preview', 'gemini-3.8-flash']))
      .resolves.toBe('gemini-3.1-flash-lite-preview');
  });

  it('skips live, tts and image models', async () => {
    await expect(resolve(async () => ['gemini-3-flash-live', 'gemini-3.1-flash-tts-preview', 'gemini-2.5-flash-image', 'gemini-3.6-flash']))
      .resolves.toBe('gemini-3.6-flash');
  });

  it('skips identifiers the adapters would reject', async () => {
    await expect(resolve(async () => ['bad model!', 'gemini-3.7-flash'])).resolves.toBe('gemini-3.7-flash');
  });

  it('falls back to the default when nothing usable exists', async () => {
    await expect(resolve(async () => [])).resolves.toBe(DEFAULT);
    await expect(resolve(async () => ['gemini-3-flash-live'])).resolves.toBe(DEFAULT);
  });

  it('does not revive the explicitly disabled default', async () => {
    const deps = { getActive: async () => ['gemini-live'], getDisabled: async () => [DEFAULT] };
    await expect(resolveAdminTextModels(DEFAULT, deps)).resolves.toEqual([]);
    await expect(resolveAdminTextModel(DEFAULT, deps)).resolves.toBeNull();
  });

  it('falls back to the default when the config cannot be read', async () => {
    await expect(resolve(async () => { throw new Error('redis down'); })).resolves.toBe(DEFAULT);
  });
});
