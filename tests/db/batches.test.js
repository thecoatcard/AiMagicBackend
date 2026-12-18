import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockDb } = vi.hoisted(() => {
  const cols = {};
  const mkCol = () => ({
    findOne: vi.fn(), insertOne: vi.fn().mockResolvedValue({ acknowledged: true }), updateOne: vi.fn(),
    createIndex: vi.fn().mockResolvedValue('batch_id_unique'),
  });
  return { mockDb: { collection: vi.fn((n) => { if (!cols[n]) cols[n] = mkCol(); return cols[n]; }) } };
});
vi.mock('../../src/db/client.js', () => ({
  getDb: vi.fn().mockResolvedValue(mockDb),
}));

import { createBatch, getBatch, ensureBatchIndexes, markBatchAdmissionAccepted, claimBatchSubmission } from '../../src/db/batches.js';

it('declares the batch lookup index without deleting or modifying legacy records', async () => {
  await expect(ensureBatchIndexes()).resolves.toBe('batch_id_unique');
  expect(mockDb.collection('batches').createIndex).toHaveBeenCalledExactlyOnceWith({ batch_id: 1 }, {
    name: 'batch_id_unique',
    unique: true,
    partialFilterExpression: { batch_id: { $type: 'string' } },
    maxTimeMS: 5_000,
  });
});

describe('createBatch()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should insert a batch document', async () => {
    mockDb.collection('batches').insertOne.mockResolvedValue({ acknowledged: true });
    await createBatch('batch-1', { jobIds: ['j1', 'j2'], userEmail: 'user@test.com', total: 2 });
    expect(mockDb.collection('batches').insertOne).toHaveBeenCalledWith(
      expect.objectContaining({ batch_id: 'batch-1', admission_status: 'unknown', job_ids: ['j1', 'j2'] }),
      { writeConcern: { w: 'majority' }, timeoutMS: 5000 },
    );
  });
});

it('only changes an unknown admission into a confirmed one', async () => {
  mockDb.collection('batches').updateOne.mockResolvedValueOnce({ acknowledged: true, matchedCount: 1 });
  await markBatchAdmissionAccepted('batch-1');
  expect(mockDb.collection('batches').updateOne).toHaveBeenCalledWith(
    { batch_id: 'batch-1', admission_status: 'unknown' },
    { $set: { admission_status: 'accepted', admission_confirmed_at: expect.any(Date) } },
    { writeConcern: { w: 'majority' }, timeoutMS: 2500 },
  );
});

it('uses a unique claim and reads only the original caller receipt after a duplicate', async () => {
  const batches = mockDb.collection('batches');
  const input = { token: 'token', batchId: 'batch-one', jobIds: ['job-one'], userEmail: 'owner@example.test', payloadHash: 'fixture' };
  batches.insertOne.mockResolvedValueOnce({ acknowledged: true });
  const first = await claimBatchSubmission(input);
  const duplicate = Object.assign(new Error('duplicate fixture'), { code: 11000 });
  batches.insertOne.mockRejectedValueOnce(duplicate);
  batches.findOne.mockResolvedValueOnce(first.record);
  const replay = await claimBatchSubmission({ ...input, batchId: 'new-id' });
  expect(replay).toEqual({ ...first, created: false });
  expect(batches.findOne).toHaveBeenLastCalledWith({ _id: first.record._id, user_email: input.userEmail },
    expect.objectContaining({ readConcern: { level: 'majority' } }));
  batches.insertOne.mockResolvedValueOnce({ acknowledged: true });
  const other = await claimBatchSubmission({ ...input, userEmail: 'other@example.test' });
  expect(other.record._id).not.toBe(first.record._id);
});

describe('getBatch()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should return batch for owner', async () => {
    mockDb.collection('batches').findOne.mockResolvedValue({ batch_id: 'b1', user_email: 'user@test.com' });
    const batch = await getBatch('b1', 'user@test.com');
    expect(batch.batch_id).toBe('b1');
  });

  it('should return null when batch not found', async () => {
    mockDb.collection('batches').findOne.mockResolvedValue(null);
    const batch = await getBatch('b999', 'user@test.com');
    expect(batch).toBeNull();
  });

  it('should throw FORBIDDEN for non-owner non-admin', async () => {
    mockDb.collection('batches').findOne.mockResolvedValue({ batch_id: 'b1', user_email: 'other@test.com' });
    await expect(getBatch('b1', 'user@test.com', false)).rejects.toThrow('Forbidden');
  });

  it('should allow admin to view any batch', async () => {
    mockDb.collection('batches').findOne.mockResolvedValue({ batch_id: 'b1', user_email: 'other@test.com' });
    const batch = await getBatch('b1', 'user@test.com', true);
    expect(batch.batch_id).toBe('b1');
  });
});
