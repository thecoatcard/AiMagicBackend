import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMockRedis } from '../helpers/mocks.js';

const mockRedis = createMockRedis();

const stores = vi.hoisted(() => ({
  snapshot: null,
  collection: {
    updateOne: vi.fn().mockResolvedValue({}),
    findOne: vi.fn(async () => stores.snapshot),
    find: vi.fn(() => ({ toArray: vi.fn().mockResolvedValue([]) })),
    countDocuments: vi.fn().mockResolvedValue(0),
  },
}));
const mockDb = vi.hoisted(() => ({
  collection: vi.fn(() => stores.collection),
}));

vi.mock('../../src/redis/client.js', () => ({ getRedis: () => mockRedis }));
vi.mock('../../src/db/client.js', () => ({ getDb: vi.fn().mockResolvedValue(mockDb) }));
vi.mock('../../src/redis/modelHealth.js', () => ({
  listAllModels: vi.fn().mockResolvedValue([]),
}));
vi.mock('../../src/redis/keyPool.js', () => ({
  getAllKeyStats: vi.fn().mockResolvedValue({}),
}));

import { saveSnapshotToMongo, clearVolatileRedisData, runDailyRotation } from '../../src/services/dailySnapshot.js';

describe('saveSnapshotToMongo()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRedis.scan.mockResolvedValue(['0', []]);
  });

  it('should upsert a snapshot document', async () => {
    const result = await saveSnapshotToMongo();
    expect(result).toHaveProperty('date');
    expect(result).toHaveProperty('models');
    expect(result).toHaveProperty('keys');
    expect(result).toHaveProperty('users');
    expect(mockDb.collection).toHaveBeenCalledWith('daily_snapshots');
  });
});

describe('clearVolatileRedisData()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stores.snapshot = null;
    mockRedis.scan.mockResolvedValue(['0', []]);
    mockRedis.unlink.mockResolvedValue(1);
    mockRedis.set.mockResolvedValue('OK');
    mockRedis.eval.mockResolvedValue(1);
  });

  it('should clear volatile redis keys', async () => {
    const result = await clearVolatileRedisData();
    expect(result).toHaveProperty('deleted');
    expect(mockRedis.unlink).toHaveBeenCalled();
  });
});

describe('runDailyRotation()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRedis.scan.mockResolvedValue(['0', []]);
    mockRedis.unlink.mockResolvedValue(1);
  });

  it('should return snapshot and cleared data', async () => {
    const result = await runDailyRotation();
    expect(result).toHaveProperty('snapshot');
    expect(result).toHaveProperty('cleared');
    expect(stores.collection.updateOne).toHaveBeenCalledWith(
      expect.any(Object),
      { $set: expect.objectContaining({ rotation_state: 'complete' }) },
    );
  });

  it('skips a date that already has a durable completion marker', async () => {
    stores.snapshot = { _id: 'date', rotation_state: 'complete' };

    const result = await runDailyRotation();

    expect(result).toEqual({ skipped: true, reason: 'already_complete' });
    expect(mockRedis.unlink).not.toHaveBeenCalled();
  });

  it('retries cleanup without overwriting a snapshot saved by a failed run', async () => {
    stores.snapshot = { _id: 'date', rotation_state: 'snapshot_saved' };
    mockRedis.scan
      .mockResolvedValueOnce(['0', ['rate:user@test.com:day:rotating:date']])
      .mockResolvedValue(['0', []]);

    const result = await runDailyRotation();

    expect(result.snapshot).toMatchObject({ resumed: true });
    expect(stores.collection.updateOne).toHaveBeenCalledWith(
      expect.any(Object),
      { $set: expect.objectContaining({ rotation_state: 'complete' }) },
    );
  });

  it('fails closed when the leader lock is unavailable', async () => {
    mockRedis.set.mockRejectedValueOnce(new Error('redis unavailable'));

    await expect(runDailyRotation()).resolves.toEqual({
      skipped: true,
      reason: 'leader_lock_unavailable',
    });
    expect(stores.collection.findOne).not.toHaveBeenCalled();
  });
});
