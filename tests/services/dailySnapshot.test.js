import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';
import { createMockRedis } from '../helpers/mocks.js';

const mockRedis = createMockRedis();
const replacementRedis = createMockRedis();
let activeRedis = mockRedis;
const store = createHash('sha256').update(JSON.stringify(['redis:', 'first.example.test', '6379', '/0'])).digest('hex');

const stores = vi.hoisted(() => ({
  snapshot: null,
  collection: {
    updateOne: vi.fn().mockResolvedValue({ acknowledged: true, matchedCount: 1 }),
    findOneAndUpdate: vi.fn(async (_filter, update) => ({ ...stores.snapshot, ...update.$set })),
    findOne: vi.fn(async () => stores.snapshot),
    find: vi.fn(() => ({ toArray: vi.fn().mockResolvedValue([]) })),
    countDocuments: vi.fn().mockResolvedValue(0),
  },
}));
const mockDb = vi.hoisted(() => ({
  collection: vi.fn(() => stores.collection),
}));

vi.mock('../../src/redis/client.js', () => ({
  getRedis: () => activeRedis,
  getActiveRedisUrl: () => activeRedis === mockRedis ? 'redis://first.example.test:6379/0' : 'redis://second.example.test:6379/0',
}));
vi.mock('../../src/db/client.js', () => ({ getDb: vi.fn().mockResolvedValue(mockDb) }));
vi.mock('../../src/redis/modelHealth.js', () => ({
  listAllModels: vi.fn().mockResolvedValue([]),
}));
vi.mock('../../src/redis/keyPool.js', () => ({
  getAllKeyStats: vi.fn().mockResolvedValue({}),
}));

import { saveSnapshotToMongo, clearVolatileRedisData, runDailyRotation, hydrateFromMongoIfNeeded } from '../../src/services/dailySnapshot.js';

describe('snapshot hydration discovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRedis.hlen = vi.fn().mockResolvedValue(1);
    mockRedis.scan.mockResolvedValue(['0', []]);
  });

  it('does not overwrite a live namespace after the first SCAN page is empty', async () => {
    mockRedis.scan.mockResolvedValueOnce(['17', []])
      .mockResolvedValueOnce(['0', ['model_health:live-fixture']]);
    await expect(hydrateFromMongoIfNeeded()).resolves.toEqual({ hydrated: false });
    expect(mockRedis.scan.mock.calls.map(args => args[0])).toEqual(['0', '17']);
    expect(mockRedis.pipeline).not.toHaveBeenCalled();
  });

  it('does not treat an unavailable scan or key-stats read as an empty namespace', async () => {
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mockRedis.scan.mockRejectedValueOnce(new Error('fixture Redis unavailable'));
      mockRedis.hlen.mockRejectedValueOnce(new Error('fixture Redis unavailable'));
      await expect(hydrateFromMongoIfNeeded()).resolves.toEqual({ hydrated: false });
      expect(mockRedis.pipeline).not.toHaveBeenCalled();
      expect(mockDb.collection).not.toHaveBeenCalled();
    } finally { log.mockRestore(); }
  });
});

describe('snapshot hydration outcomes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRedis.hlen = vi.fn().mockResolvedValue(1);
    mockRedis.scan.mockResolvedValue(['0', []]);
  });

  it('counts only confirmed model pipeline results, not per-command errors or missing receipts', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    stores.snapshot = { model_health: [{ model: 'fixture-one' }, { model: 'fixture-two' }, { model: 'fixture-three' }] };
    mockRedis._pipeline.exec.mockResolvedValueOnce([[null, 1], [new Error('fixture command failure'), null]]);
    try {
      await expect(hydrateFromMongoIfNeeded()).resolves.toEqual({
        hydrated: true, keyStats: 0, models: 1, unconfirmed: 2,
      });
      expect(warn).toHaveBeenCalledWith('[DailySnapshot] Some snapshot writes were not acknowledged', { count: 2 });
    } finally { stores.snapshot = null; warn.mockRestore(); }
  });

  it('counts no restores when the pipeline disconnects', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    stores.snapshot = { model_health: [{ model: 'fixture-offline' }] };
    mockRedis._pipeline.exec.mockRejectedValueOnce(new Error('fixture disconnected'));
    try {
      await expect(hydrateFromMongoIfNeeded()).resolves.toEqual({
        hydrated: false, keyStats: 0, models: 0, unconfirmed: 1,
      });
    } finally { stores.snapshot = null; warn.mockRestore(); }
  });
});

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
    activeRedis = mockRedis;
    stores.snapshot = null;
    mockRedis.scan.mockResolvedValue(['0', []]);
    mockRedis.unlink.mockResolvedValue(1);
    let token;
    mockRedis.set.mockImplementation(async (_key, value) => { token = value; return 'OK'; });
    mockRedis.get.mockImplementation(async () => token);
  });

  it('should return snapshot and cleared data', async () => {
    const result = await runDailyRotation();
    expect(result).toHaveProperty('snapshot');
    expect(result).toHaveProperty('cleared');
    expect(stores.collection.updateOne).toHaveBeenCalledWith(
      expect.any(Object),
      { $set: expect.objectContaining({ rotation_state: 'complete' }) },
      expect.objectContaining({ writeConcern: { w: 'majority' } }),
    );
  });

  it('skips a date that already has a durable completion marker', async () => {
    stores.snapshot = { _id: 'date', rotation_state: 'complete' };

    const result = await runDailyRotation();

    expect(result).toEqual({ skipped: true, reason: 'already_complete' });
    expect(mockRedis.unlink).not.toHaveBeenCalled();
  });

  it('retries cleanup without overwriting a snapshot saved by a failed run', async () => {
    stores.snapshot = { _id: 'date', rotation_state: 'snapshot_saved', rotation_store: store };
    mockRedis.scan
      .mockResolvedValueOnce(['0', ['rate:user@test.com:day:rotating:date']])
      .mockResolvedValue(['0', []]);

    const result = await runDailyRotation();

    expect(result.snapshot).toMatchObject({ resumed: true });
    expect(stores.collection.updateOne).toHaveBeenCalledWith(
      expect.any(Object),
      { $set: expect.objectContaining({ rotation_state: 'complete' }) },
      expect.objectContaining({ writeConcern: { w: 'majority' } }),
    );
  });

  it('does not scan or clear the replacement Redis when the active endpoint changes mid-rotation', async () => {
    mockRedis.scan.mockImplementationOnce(async () => {
      activeRedis = replacementRedis;
      return ['0', []];
    });
    try {
      await expect(runDailyRotation()).resolves.toEqual({ skipped: true, reason: 'rotation_store_changed' });
      expect(replacementRedis.scan).not.toHaveBeenCalled();
      expect(replacementRedis.unlink).not.toHaveBeenCalled();
      expect(mockRedis.unlink).not.toHaveBeenCalled();
    } finally { activeRedis = mockRedis; }
  });

  it('does not clean up a durable snapshot created against a different endpoint', async () => {
    stores.snapshot = { _id: 'date', rotation_state: 'snapshot_saved', rotation_store: 'fixture-different-store' };
    await expect(runDailyRotation()).resolves.toEqual({ skipped: true, reason: 'rotation_store_unverified' });
    expect(stores.collection.findOneAndUpdate).not.toHaveBeenCalled();
    expect(mockRedis.scan).not.toHaveBeenCalled();
    expect(mockRedis.unlink).not.toHaveBeenCalled();
  });

  it('stops without a completion receipt if the atomic cleanup no longer owns the lease', async () => {
    mockRedis.scan.mockResolvedValueOnce(['0', []]).mockResolvedValueOnce(['0', []])
      .mockResolvedValueOnce(['0', ['model_health:fixture']]);
    mockRedis.eval.mockResolvedValueOnce(-1);
    await expect(runDailyRotation()).resolves.toEqual({ skipped: true, reason: 'rotation_lock_lost' });
    expect(mockRedis.eval.mock.calls[0][0]).toContain('unlink with lease');
    expect(stores.collection.updateOne).not.toHaveBeenCalledWith(
      expect.anything(), { $set: expect.objectContaining({ rotation_state: 'complete' }) }, expect.anything(),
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
it('snapshot lock and hydration failure diagnostics omit underlying database/Redis error detail',async()=>{
 vi.clearAllMocks();const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
 try{mockRedis.set.mockRejectedValueOnce(Error('PRIVATE-LOCK-ERROR'));await expect(runDailyRotation()).resolves.toEqual({skipped:true,reason:'leader_lock_unavailable'});
 mockRedis.scan.mockRejectedValueOnce(Error('PRIVATE-SCAN-ERROR'));mockRedis.hlen=vi.fn().mockRejectedValueOnce(Error('PRIVATE-HYDRATION-ERROR'));
 await expect(hydrateFromMongoIfNeeded()).resolves.toMatchObject({hydrated:false});expect(warn).toHaveBeenCalled();expect(JSON.stringify(warn.mock.calls)).not.toContain('PRIVATE');}
 finally{warn.mockRestore();}
});

