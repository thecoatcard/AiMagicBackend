import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockDb } = vi.hoisted(() => {
  const cols = {};
  const mkCol = () => ({
    findOne: vi.fn(), find: vi.fn(() => ({ sort: vi.fn().mockReturnThis(), skip: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(), toArray: vi.fn().mockResolvedValue([]) })),
    insertOne: vi.fn().mockResolvedValue({ insertedId: { toString: () => '507f1f77bcf86cd799439011' } }),
    deleteOne: vi.fn().mockResolvedValue({ acknowledged: true, deletedCount: 1 }),
    deleteMany: vi.fn().mockResolvedValue({ acknowledged: true, deletedCount: 0 }),
    countDocuments: vi.fn().mockResolvedValue(0),
    aggregate: vi.fn(() => ({ toArray: vi.fn().mockResolvedValue([]) })),
    createIndex: vi.fn().mockResolvedValue('ok'),
    findOneAndUpdate: vi.fn(), findOneAndDelete: vi.fn(),
    updateMany: vi.fn().mockResolvedValue({ acknowledged: true, matchedCount: 0, modifiedCount: 0 }),
  });
  return { mockDb: {
    collection: vi.fn((n) => { if (!cols[n]) cols[n] = mkCol(); return cols[n]; }),
    client: { withSession: async callback => callback({ withTransaction: async apply => apply() }) },
  } };
});
vi.mock('../../src/db/client.js', () => ({
  getDb: vi.fn().mockResolvedValue(mockDb),
}));

import { createTicket, getTicketById, listTickets, updateTicket, deleteTicket, getTicketStats, bulkCloseTickets } from '../../src/db/tickets.js';

describe('createTicket()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const fakeId = { toString: () => '507f1f77bcf86cd799439011' };
    mockDb.collection('tickets').insertOne.mockResolvedValue({ insertedId: fakeId });
    mockDb.collection('tickets').findOne.mockResolvedValue({
      _id: fakeId,
      user_email: 'user@test.com',
      subject: 'Bug',
      description: 'desc',
      priority: 'medium',
      status: 'open',
      admin_response: null,
      created_at: new Date(),
      updated_at: new Date(),
    });
  });

  it('should create and return a ticket', async () => {
    const ticket = await createTicket({ userEmail: 'user@test.com', subject: 'Bug', description: 'desc' });
    expect(ticket).toBeDefined();
    expect(ticket.id).toBeDefined();
    expect(ticket.status).toBe('open');
  });
});

describe('getTicketById()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should return null for invalid id', async () => {
    const result = await getTicketById('invalid');
    expect(result).toBeNull();
    expect(mockDb.collection('tickets').findOne).not.toHaveBeenCalled();
  });

  it('returns null only for a confirmed absent ticket', async () => {
    mockDb.collection('tickets').findOne.mockResolvedValueOnce(null);
    await expect(getTicketById('507f1f77bcf86cd799439011')).resolves.toBeNull();
  });

  it('returns a typed backend error when Mongo cannot complete the lookup', async () => {
    mockDb.collection('tickets').findOne.mockRejectedValueOnce(new Error('fixture connection error'));
    await expect(getTicketById('507f1f77bcf86cd799439011')).rejects.toMatchObject({
      statusCode: 503, code: 'TICKET_LOOKUP_UNAVAILABLE',
    });
  });
});

describe('updateTicket()', () => {
  it('only reports a transition when the status changed in the atomic update', async () => {
    const id = '507f1f77bcf86cd799439011';
    const col = mockDb.collection('tickets');
    const doc = { _id: id, subject: 'fixture', status: 'open', priority: 'medium' };
    col.findOneAndUpdate.mockResolvedValueOnce(doc).mockResolvedValueOnce({ ...doc, status: 'closed' });
    await expect(updateTicket(id, { status: 'closed' })).resolves.toMatchObject({
      statusChanged: true, ticket: { status: 'closed', priority: 'medium' },
    });
    await expect(updateTicket(id, { status: 'closed', priority: 'high' })).resolves.toMatchObject({
      statusChanged: false, ticket: { status: 'closed', priority: 'high' },
    });
    expect(col.findOneAndUpdate).toHaveBeenLastCalledWith(expect.anything(),
      { $set: { status: 'closed', priority: 'high', updated_at: expect.any(Date) } },
      { returnDocument: 'before' });
  });

  it('surfaces an unconfirmed update distinctly from a missing ticket', async () => {
    const id = '507f1f77bcf86cd799439011';
    mockDb.collection('tickets').findOneAndUpdate.mockRejectedValueOnce(new Error('fixture failed'))
      .mockResolvedValueOnce(null);
    await expect(updateTicket(id, { status: 'closed' })).rejects.toMatchObject({
      code: 'TICKET_UPDATE_UNCONFIRMED', statusCode: 503,
    });
    await expect(updateTicket(id, { status: 'closed' })).resolves.toBeNull();
  });
});

describe('listTickets()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.collection('tickets').aggregate.mockReturnValue({ toArray: vi.fn().mockResolvedValue([]) });
    mockDb.collection('tickets').countDocuments.mockResolvedValue(0);
  });

  it('should return tickets and total', async () => {
    const result = await listTickets();
    expect(result).toHaveProperty('tickets');
    expect(result).toHaveProperty('total');
    const pipeline = mockDb.collection('tickets').aggregate.mock.calls[0][0];
    expect(pipeline[1]).toEqual({ $sort: { created_at: -1, _id: -1 } });
    expect(pipeline[3]).toEqual({ $limit: 50 });
    expect(pipeline[4].$project).not.toHaveProperty('messages');
    expect(pipeline[5].$project.messages.$cond[1][0].text.$substrCP[2]).toBe(512);
  });
});

describe('deleteTicket()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should return true when deleted', async () => {
    mockDb.collection('tickets').findOneAndDelete.mockResolvedValue({
      _id: '507f1f77bcf86cd799439011', user_email: 'fixture@example.invalid',
    });
    expect(await deleteTicket('507f1f77bcf86cd799439011')).toBe(true);
  });

  it('should return false for invalid id', async () => {
    mockDb.collection('tickets').deleteOne.mockRejectedValue(new Error('bad id'));
    expect(await deleteTicket('invalid')).toBe(false);
  });
});

describe('getTicketStats()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.collection('tickets').countDocuments.mockResolvedValue(5);
    mockDb.collection('tickets').aggregate.mockReturnValue({ toArray: vi.fn().mockResolvedValue([]) });
  });

  it('should return stats', async () => {
    const stats = await getTicketStats();
    expect(stats.total).toBe(5);
    expect(stats).toHaveProperty('by_status');
    expect(stats).toHaveProperty('by_priority');
  });
});
