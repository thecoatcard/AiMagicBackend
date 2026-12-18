import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockDb } = vi.hoisted(() => {
  const cols = {};
  const mkCol = () => ({
    findOne: vi.fn(), find: vi.fn(() => ({ sort: vi.fn().mockReturnThis(), skip: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(), toArray: vi.fn().mockResolvedValue([]) })),
    insertOne: vi.fn().mockResolvedValue({}), updateOne: vi.fn().mockResolvedValue({}),
    countDocuments: vi.fn().mockResolvedValue(0), createIndex: vi.fn().mockResolvedValue('ok'),
  });
  return { mockDb: { collection: vi.fn((n) => { if (!cols[n]) cols[n] = mkCol(); return cols[n]; }) } };
});
vi.mock('../../src/db/client.js', () => ({
  getDb: vi.fn().mockResolvedValue(mockDb),
}));

import { writeAuditLog, listAuditLog, ensureAuditLogIndexes } from '../../src/db/auditLog.js';

describe('writeAuditLog()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should not throw (fire-and-forget)', () => {
    expect(() => writeAuditLog({
      actorEmail: 'admin@test.com',
      action: 'block_user',
      targetEmail: 'user@test.com',
    })).not.toThrow();
  });
});

describe('best-effort audit write failures', () => {
  it('emits bounded aggregate warnings without event data or raw errors', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10_000_000);
    const insert = mockDb.collection('audit_log').insertOne;
    const event = { actorEmail: 'private-actor@example.invalid', action: 'fixture-private' };
    try {
      insert.mockRejectedValueOnce(new Error('fixture private upstream error'))
        .mockRejectedValueOnce(new Error('fixture private upstream error'))
        .mockRejectedValueOnce(new Error('fixture private upstream error'));
      writeAuditLog(event);
      await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
      writeAuditLog(event);
      // Let the rejected write reach the warning cooldown before advancing.
      await new Promise(resolve => setImmediate(resolve));
      expect(warn).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(10_060_000);
      writeAuditLog(event);
      await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(2));
      expect(warn.mock.calls).toEqual([
        ['[audit] Best-effort audit writes were not confirmed', { count: 1 }],
        ['[audit] Best-effort audit writes were not confirmed', { count: 2 }],
      ]);
    } finally {
      warn.mockRestore();
      clock.mockRestore();
    }
  });
});

describe('listAuditLog()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const mockFind = {
      sort: vi.fn().mockReturnThis(),
      skip: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      toArray: vi.fn().mockResolvedValue([{ action: 'test' }]),
    };
    mockDb.collection('audit_log').find.mockReturnValue(mockFind);
    mockDb.collection('audit_log').countDocuments.mockResolvedValue(1);
  });

  it('should return logs and total', async () => {
    const result = await listAuditLog();
    expect(result.logs).toHaveLength(1);
    expect(result.total).toBe(1);
  });

  it('uses the same unambiguous ordering on each offset page', async () => {
    const col = mockDb.collection('audit_log');
    await listAuditLog({ limit: 1, skip: 0 });
    await listAuditLog({ limit: 1, skip: 1 });
    const cursor = col.find.mock.results[0].value;
    expect(cursor.sort.mock.calls).toEqual([
      [{ created_at: -1, _id: -1 }], [{ created_at: -1, _id: -1 }],
    ]);
    expect(cursor.skip.mock.calls).toEqual([[0], [1]]);
  });

  it('should apply filters', async () => {
    await listAuditLog({ actorEmail: 'admin@test.com', action: 'block_user' });
    expect(mockDb.collection('audit_log').find).toHaveBeenCalled();
  });
});

describe('ensureAuditLogIndexes()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should create indexes', async () => {
    mockDb.collection('audit_log').createIndex.mockResolvedValue('ok');
    await ensureAuditLogIndexes();
    expect(mockDb.collection('audit_log').createIndex).toHaveBeenCalledWith({ created_at: -1, _id: -1 });
  });
});
