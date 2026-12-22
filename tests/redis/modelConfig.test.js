import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMockRedis } from '../helpers/mocks.js';

const mockRedis = { ...createMockRedis(), hmget: vi.fn().mockResolvedValue([null, null]) };
vi.mock('../../src/redis/client.js', () => ({ getRedis: () => mockRedis }));
vi.mock('../../src/db/config.js', () => ({
  compareAndSetFallbackModels: vi.fn(async (revision, snapshot) => ({ revision: (revision ?? 0) + 1, ...snapshot })),
  getPersistentConfig: vi.fn().mockResolvedValue(null),
}));

import { compareAndSetFallbackModels, getPersistentConfig } from '../../src/db/config.js';
import {
  getFallbackModels, getImageModels, getModelConfig, getActiveFallbackModels, getDecisionModelConfig, invalidateFallbackModelCache, loadModelConfigFromDb,
  updateModelConfig, addFallbackModel, removeFallbackModel, toggleFallbackModelStatus,
  DEFAULT_FALLBACK_MODELS,
} from '../../src/redis/modelConfig.js';

describe('restore model assignments', () => {
  it('restores saved image-only routing to the Redis client being hydrated', async () => {
    vi.mocked(getPersistentConfig).mockResolvedValueOnce(null).mockResolvedValueOnce({ image_models: ['fixture-image'] });
    const replacement = { hset: vi.fn().mockResolvedValue(1) };
    await expect(loadModelConfigFromDb(replacement)).resolves.toBe(true);
    expect(replacement.hset).toHaveBeenCalledExactlyOnceWith('model:config', 'image_models', '["fixture-image"]');
  });

  it('restores text and image assignments together without promoting malformed image data', async () => {
    vi.mocked(getPersistentConfig).mockResolvedValueOnce({ fallback_models: ['fixture-text'], disabled_models: [] })
      .mockResolvedValueOnce({ image_models: ['fixture-image'] });
    const replacement = { hset: vi.fn().mockResolvedValue(1), eval: vi.fn().mockResolvedValue(1) };
    await expect(loadModelConfigFromDb(replacement)).resolves.toBe(true);
    expect(replacement.hset).toHaveBeenCalledExactlyOnceWith('model:config', 'image_models', '["fixture-image"]');
    expect(replacement.eval).toHaveBeenCalledExactlyOnceWith(expect.any(String), 1, 'model:config', '0', '["fixture-text"]', '[]');
    vi.mocked(getPersistentConfig).mockResolvedValueOnce(null).mockResolvedValueOnce({ image_models: ['not a model'] });
    await expect(loadModelConfigFromDb(replacement)).resolves.toBe(false);
    expect(replacement.hset).toHaveBeenCalledTimes(1);
  });
});

describe('getFallbackModels()', () => {
  it('puts Gemma models last because they reject system instructions and tools', () => {
    const gemma = DEFAULT_FALLBACK_MODELS.filter(model => model.startsWith('gemma-'));
    expect(gemma.length).toBeGreaterThan(0);
    expect(DEFAULT_FALLBACK_MODELS.slice(-gemma.length)).toEqual(gemma);
    expect(DEFAULT_FALLBACK_MODELS[0].startsWith('gemma-')).toBe(false);
  });

  beforeEach(() => { vi.clearAllMocks(); });

  it('should return default models when Redis has no config', async () => {
    mockRedis.hget.mockResolvedValue(null);
    const models = await getFallbackModels();
    expect(models).toEqual(DEFAULT_FALLBACK_MODELS);
  });

  it('should return stored models from Redis', async () => {
    mockRedis.hget.mockResolvedValue(JSON.stringify(['model-x', 'model-y']));
    const models = await getFallbackModels();
    expect(models).toEqual(['model-x', 'model-y']);
  });

  it('should return defaults on parse error', async () => {
    mockRedis.hget.mockResolvedValue('invalid-json');
    const models = await getFallbackModels();
    expect(models).toEqual(DEFAULT_FALLBACK_MODELS);
  });
});

describe('active model config integrity', () => {
  it('does not treat invalid JSON shapes as actual model arrays', async () => {
    mockRedis.hget.mockResolvedValueOnce('{"not":"a list"}');
    expect(await getFallbackModels()).toEqual(DEFAULT_FALLBACK_MODELS);
    mockRedis.hget.mockResolvedValueOnce('[]');
    expect(await getFallbackModels()).toEqual([]);
  });

  it('does not let a delayed old read resurrect models after invalidation', async () => {
    invalidateFallbackModelCache();
    const old = Promise.withResolvers();
    mockRedis.hmget.mockReturnValueOnce(old.promise);
    for (let i = 0; i < 4; i++) mockRedis.hmget.mockResolvedValueOnce(['["fixture-current"]', '[]']);
    const staleRead = getActiveFallbackModels();
    invalidateFallbackModelCache();
    await expect(getActiveFallbackModels()).resolves.toEqual(['fixture-current']);
    old.resolve(['["fixture-obsolete"]', '[]']);
    await expect(staleRead).resolves.toEqual(['fixture-current']);
    const models = await getActiveFallbackModels();
    models.pop();
    await expect(getActiveFallbackModels()).resolves.toEqual(['fixture-current']);
    invalidateFallbackModelCache();
  });

  it('sees a peer update on the next read even without a local invalidation', async () => {
    mockRedis.hmget.mockResolvedValueOnce(['["first","second"]', '[]'])
      .mockResolvedValueOnce(['["first","second"]', '["first"]']);
    expect(await getActiveFallbackModels()).toEqual(['first', 'second']);
    expect(await getActiveFallbackModels()).toEqual(['second']);
  });

  it('writes pool membership and disabled models as one Redis update', async () => {
    mockRedis.eval.mockClear();
    await updateModelConfig({ fallbackModels: ['first', 'second'], disabledModels: ['first'] });
    expect(mockRedis.eval).toHaveBeenCalledExactlyOnceWith(expect.any(String), 1, 'model:config', '1',
      '["first","second"]', '["first"]');
  });

  it('reports no primary instead of naming a disabled model', async () => {
    mockRedis.hmget.mockResolvedValueOnce(['["only-model"]', '["only-model"]']);
    await expect(getModelConfig()).resolves.toMatchObject({ primary_model: null });
  });
});

describe('getModelConfig()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should return primary_model and fallback_models', async () => {
    mockRedis.hmget.mockResolvedValueOnce([JSON.stringify(['model-a', 'model-b']), '[]']);
    const config = await getModelConfig();
    expect(config.primary_model).toBe('model-a');
    expect(config.fallback_models).toEqual(['model-a', 'model-b']);
  });
});

describe('revisioned fallback writes', () => {
  it('preserves concurrent add and disable operations and fences delayed publications', async () => {
    let saved = { fallback_models: ['source'], disabled_models: [], revision: 4 };
    let live;
    const gate = Promise.withResolvers();
    const delayed = Promise.withResolvers();
    const canonicalRead = vi.mocked(getPersistentConfig);
    const commit = vi.mocked(compareAndSetFallbackModels);
    canonicalRead.mockImplementation(async () => saved);
    commit.mockImplementation(async (revision, fields) => {
      if (revision !== saved.revision) return null;
      saved = { ...fields, revision: revision + 1 };
      return saved;
    });
    mockRedis.eval.mockImplementation(async (_script, _keys, _hash, revision, models, disabled) => {
      if (revision === '5') {
        delayed.resolve();
        await gate.promise;
      }
      const next = Number(revision);
      if (live?.revision >= next) return 0;
      live = { revision: next, fallback_models: JSON.parse(models), disabled_models: JSON.parse(disabled) };
      return 1;
    });
    try {
      const first = addFallbackModel('candidate');
      const second = toggleFallbackModelStatus('source', true);
      await delayed.promise;
      await expect(second).resolves.toEqual({ updated: true });
      expect(commit).toHaveBeenCalledWith(4, { fallback_models: ['source'], disabled_models: ['source'] });
      expect(commit).toHaveBeenCalledWith(5, { fallback_models: ['source', 'candidate'], disabled_models: ['source'] });
      gate.resolve();
      await expect(first).resolves.toEqual({ added: true });
      expect(saved).toEqual({ revision: 6, fallback_models: ['source', 'candidate'], disabled_models: ['source'] });
      expect(live).toEqual(saved);
    } finally {
      gate.resolve();
      canonicalRead.mockReset().mockResolvedValue(null);
      commit.mockReset().mockImplementation(async (revision, fields) => ({ revision: (revision ?? 0) + 1, ...fields }));
      mockRedis.eval.mockReset().mockResolvedValue(0);
    }
  });

  it('never changes Redis if the durable write is not confirmed', async () => {
    mockRedis.eval.mockClear();
    vi.mocked(compareAndSetFallbackModels).mockRejectedValueOnce(new Error('database unavailable'));
    await expect(addFallbackModel('fixture-new')).rejects.toMatchObject({ code: 'MODEL_CONFIG_SAVE_UNCONFIRMED' });
    expect(mockRedis.eval).not.toHaveBeenCalled();
  });

  it('reports a saved but unpublished change without repeating its write', async () => {
    vi.mocked(compareAndSetFallbackModels).mockClear();
    mockRedis.eval.mockRejectedValueOnce(new Error('redis unavailable'));
    await expect(addFallbackModel('fixture-new')).rejects.toMatchObject({ code: 'MODEL_CONFIG_PUBLISH_PENDING' });
    expect(compareAndSetFallbackModels).toHaveBeenCalledOnce();
  });
});

describe('addFallbackModel()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should add a new model to the end', async () => {
    mockRedis.hmget.mockResolvedValueOnce(['["model-a"]', '[]']);
    const result = await addFallbackModel('model-b');
    expect(result.added).toBe(true);
  });

  it('should return already_exists for duplicate', async () => {
    mockRedis.hmget.mockResolvedValueOnce(['["model-a"]', '[]']);
    const result = await addFallbackModel('model-a');
    expect(result.added).toBe(false);
    expect(result.reason).toBe('already_exists');
  });
});

describe('removeFallbackModel()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should remove existing model', async () => {
    mockRedis.hmget.mockResolvedValueOnce([JSON.stringify(['model-a', 'model-b']), '[]']);
    mockRedis.hset.mockResolvedValue(1);
    const result = await removeFallbackModel('model-a');
    expect(result.removed).toBe(true);
  });

  it('should return not_found for missing model', async () => {
    mockRedis.hmget.mockResolvedValueOnce([JSON.stringify(['model-a']), '[]']);
    const result = await removeFallbackModel('model-x');
    expect(result.removed).toBe(false);
    expect(result.reason).toBe('not_found');
  });
});

describe('Decision model config snapshot',()=>{
  it('reads active and disabled in a single atomic hash read',async()=>{
    mockRedis.hmget.mockClear().mockResolvedValueOnce(['["fixture-a","fixture-b"]','["fixture-b","fixture-import"]']);
    expect(await getDecisionModelConfig()).toEqual({active:['fixture-a'],disabled:['fixture-b','fixture-import']});
    expect(mockRedis.hmget).toHaveBeenCalledExactlyOnceWith('model:config','fallback_models','disabled_models');
  });
  it.each(['not-json','{"a":1}','[1]'])('fails closed on malformed disabled model data %s',async raw=>{
    mockRedis.hmget.mockResolvedValueOnce(['["fixture-a"]',raw]);
    await expect(getDecisionModelConfig()).rejects.toThrow();
  });
});
