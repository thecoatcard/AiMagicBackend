import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockDb } = vi.hoisted(() => {
  const cols = {};
  const mkCol = () => ({
    findOne: vi.fn(), find: vi.fn(() => ({ sort: vi.fn().mockReturnThis(), skip: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(), toArray: vi.fn().mockResolvedValue([]) })),
    insertOne: vi.fn().mockResolvedValue({ insertedId: { toString: () => '507f1f77bcf86cd799439011' } }),
    findOneAndDelete: vi.fn(),
    deleteOne: vi.fn().mockResolvedValue({ deletedCount: 1 }),
    countDocuments: vi.fn().mockResolvedValue(0),
    findOneAndUpdate: vi.fn(),
    createIndex: vi.fn().mockResolvedValue('ok'),
  });
  return { mockDb: { collection: vi.fn((n) => { if (!cols[n]) cols[n] = mkCol(); return cols[n]; }) } };
});
vi.mock('../../src/db/client.js', () => ({
  getDb: vi.fn().mockResolvedValue(mockDb),
}));
vi.mock('../../src/db/gridfs.js', () => ({
  getToolsBucket: vi.fn().mockResolvedValue({ delete: vi.fn() }),
}));

import { createTool, getTool, listTools, updateTool, deleteTool, toggleToolActive, incrementDownloadCount } from '../../src/db/tools.js';

describe('createTool()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const fakeId = { toString: () => '507f1f77bcf86cd799439011' };
    mockDb.collection('tools').insertOne.mockResolvedValue({ insertedId: fakeId });
  });

  it('should insert and return a tool', async () => {
    const tool = await createTool({
      name: 'My Tool',
      description: 'A test tool',
      type: 'external',
      created_by: 'admin@test.com',
    });
    expect(tool).toBeDefined();
    expect(tool.name).toBe('My Tool');
  });
});

describe('getTool()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should return null for invalid id', async () => {
    mockDb.collection('tools').findOne.mockRejectedValue(new Error('bad'));
    expect(await getTool('invalid')).toBeNull();
  });
});

describe('listTools()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const mockFind = {
      sort: vi.fn().mockReturnThis(),
      skip: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      toArray: vi.fn().mockResolvedValue([]),
    };
    mockDb.collection('tools').find.mockReturnValue(mockFind);
    mockDb.collection('tools').countDocuments.mockResolvedValue(0);
  });

  it('should return items and total', async () => {
    const result = await listTools();
    expect(result).toHaveProperty('items');
    expect(result).toHaveProperty('total');
  });
});

describe('deleteTool()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should return false for invalid id', async () => {
    mockDb.collection('tools').findOne.mockRejectedValue(new Error('bad'));
    expect(await deleteTool('invalid')).toBe(false);
  });

  it('keeps the file when metadata deletion fails', async () => {
    const { getToolsBucket } = await import('../../src/db/gridfs.js');
    mockDb.collection('tools').findOneAndDelete.mockRejectedValueOnce(new Error('write failed'));
    await expect(deleteTool('507f1f77bcf86cd799439011')).rejects.toMatchObject({
      statusCode: 503, code: 'TOOL_STORAGE_UNAVAILABLE',
    });
    expect(getToolsBucket).not.toHaveBeenCalled();
  });

  it('should delete tool and return true', async () => {
    mockDb.collection('tools').findOne.mockResolvedValue({ _id: 'id', file_id: null });
    mockDb.collection('tools').findOneAndDelete.mockResolvedValue({ file_id: null });
    expect(await deleteTool('507f1f77bcf86cd799439011')).toBe(true);
  });
});

describe('Tool storage outcomes', () => {
  const id = '507f1f77bcf86cd799439011';

  it('distinguishes absent tools from an unavailable lookup', async () => {
    const col = mockDb.collection('tools');
    col.findOne.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('fixture offline'));
    await expect(getTool(id)).resolves.toBeNull();
    await expect(getTool(id)).rejects.toMatchObject({ statusCode: 503, code: 'TOOL_STORAGE_UNAVAILABLE' });
  });

  it('returns a typed conflict for a known duplicate metadata write', async () => {
    const col = mockDb.collection('tools');
    col.findOneAndUpdate.mockRejectedValueOnce(Object.assign(new Error('fixture duplicate'), { code: 11000 }));
    await expect(updateTool(id, { name: 'fixture' })).rejects.toMatchObject({ statusCode: 409, code: 'DUPLICATE_NAME' });
  });

  it('reports storage failure distinctly when toggling or deleting', async () => {
    const col = mockDb.collection('tools');
    col.findOneAndUpdate.mockRejectedValueOnce(new Error('fixture offline'));
    col.findOneAndDelete.mockRejectedValueOnce(new Error('fixture offline'));
    await expect(toggleToolActive(id)).rejects.toMatchObject({ statusCode: 503, code: 'TOOL_STORAGE_UNAVAILABLE' });
    await expect(deleteTool(id)).rejects.toMatchObject({ statusCode: 503, code: 'TOOL_STORAGE_UNAVAILABLE' });
  });
});

describe('incrementDownloadCount()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should return new count', async () => {
    mockDb.collection('tools').findOneAndUpdate.mockResolvedValue({ download_count: 5 });
    expect(await incrementDownloadCount('507f1f77bcf86cd799439011')).toBe(5);
  });

  it('stores redirects in their own counter', async () => {
    const col = mockDb.collection('tools');
    col.findOneAndUpdate.mockResolvedValueOnce({ redirect_count: 5 });
    await expect(incrementDownloadCount('507f1f77bcf86cd799439011', 'redirect')).resolves.toBe(5);
    expect(col.findOneAndUpdate).toHaveBeenLastCalledWith(expect.anything(), { $inc: { redirect_count: 1 } },
      { returnDocument: 'after', projection: { redirect_count: 1 } });
  });

  it('should return null for invalid id', async () => {
    expect(await incrementDownloadCount('invalid')).toBeNull();
    expect(mockDb.collection('tools').findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('lets callers observe a failed counter write separately from a missing record', async () => {
    const attempted = mockDb.collection('tools').findOneAndUpdate;
    const error = new Error('fixture storage unavailable');
    attempted.mockRejectedValueOnce(error).mockResolvedValueOnce(null);
    await expect(incrementDownloadCount('507f1f77bcf86cd799439011')).rejects.toBe(error);
    await expect(incrementDownloadCount('507f1f77bcf86cd799439011')).resolves.toBeNull();
  });
});
