import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockDb } = vi.hoisted(() => {
  const cols = {};
  const mkCol = () => ({ findOne: vi.fn(), updateOne: vi.fn().mockResolvedValue({}), findOneAndUpdate: vi.fn() });
  return { mockDb: { collection: vi.fn((n) => { if (!cols[n]) cols[n] = mkCol(); return cols[n]; }) } };
});
vi.mock('../../src/db/client.js', () => ({
  getDb: vi.fn().mockResolvedValue(mockDb),
}));

import { savePersistentConfig, getPersistentConfig, commitSystemConfigDelta, initializeSystemConfig, compareAndSetFallbackModels } from '../../src/db/config.js';

describe('savePersistentConfig()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should upsert config document', async () => {
    mockDb.collection('config').updateOne.mockResolvedValue({});
    await savePersistentConfig('system', { maintenance_mode: '0' });
    expect(mockDb.collection('config').updateOne).toHaveBeenCalled();
  });
});

describe('revisioned system settings', () => {
  it('updates only the requested fields and returns the majority-committed snapshot', async () => {
    const col = mockDb.collection('config');
    const saved = { _id: 'system', revision: 7, generation_enabled: '0', maintenance_mode: '1' };
    col.findOneAndUpdate.mockResolvedValueOnce(saved);
    await expect(commitSystemConfigDelta({ generation_enabled: '0' })).resolves.toBe(saved);
    expect(col.findOneAndUpdate).toHaveBeenLastCalledWith(
      { _id: 'system' },
      { $set: { generation_enabled: '0', updated_at: expect.any(Date) }, $inc: { revision: 1 } },
      { upsert: true, returnDocument: 'after', writeConcern: { w: 'majority' } },
    );
  });

  it('only applies startup defaults on insert', async () => {
    const col = mockDb.collection('config');
    const existing = { _id: 'system', revision: 8, generation_enabled: '0' };
    col.findOneAndUpdate.mockResolvedValueOnce(existing);
    await expect(initializeSystemConfig({ generation_enabled: '1' })).resolves.toBe(existing);
    expect(col.findOneAndUpdate).toHaveBeenLastCalledWith({ _id: 'system' },
      { $setOnInsert: { generation_enabled: '1', revision: 0, updated_at: expect.any(Date) } },
      expect.objectContaining({ upsert: true }));
  });
});

describe('fallback model write fencing', () => {
  const fields = { fallback_models: ['demo'], disabled_models: [] };
  it('commits membership and disable state against one revision with majority acknowledgment', async () => {
    const col = mockDb.collection('config');
    col.updateOne.mockResolvedValueOnce({ acknowledged: true, matchedCount: 1 });
    await expect(compareAndSetFallbackModels(3, fields)).resolves.toEqual({ ...fields, revision: 4 });
    expect(col.updateOne).toHaveBeenLastCalledWith({ _id: 'models', revision: 3 },
      { $set: { ...fields, revision: 4, updated_at: expect.any(Date) } },
      { upsert: false, writeConcern: { w: 'majority' }, timeoutMS: 5000 });
  });

  it('treats stale revisions and a lost first-write race as conflicts, not success', async () => {
    const col = mockDb.collection('config');
    col.updateOne.mockResolvedValueOnce({ acknowledged: true, matchedCount: 0 })
      .mockRejectedValueOnce(Object.assign(new Error('fixture duplicate'), { code: 11000, keyPattern: { _id: 1 } }));
    await expect(compareAndSetFallbackModels(3, fields)).resolves.toBeNull();
    await expect(compareAndSetFallbackModels(undefined, fields)).resolves.toBeNull();
    expect(col.updateOne).toHaveBeenLastCalledWith({ _id: 'models', revision: { $exists: false } },
      expect.any(Object), expect.objectContaining({ upsert: true }));
  });
});

describe('getPersistentConfig()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should return config document', async () => {
    mockDb.collection('config').findOne.mockResolvedValue({ _id: 'system', maintenance_mode: '0' });
    const result = await getPersistentConfig('system');
    expect(result._id).toBe('system');
  });

  it('should return null when not found', async () => {
    mockDb.collection('config').findOne.mockResolvedValue(null);
    const result = await getPersistentConfig('nonexistent');
    expect(result).toBeNull();
  });
});
