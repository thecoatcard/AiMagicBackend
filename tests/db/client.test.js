import { beforeEach, describe, expect, it, vi } from 'vitest';

const mongo = vi.hoisted(() => ({
  clients: [],
  connect: vi.fn(),
  requestIndexes: vi.fn(),
  errorIndexes: vi.fn(),
  announcementIndexes: vi.fn(),
  userIndexes: vi.fn(),
  notificationIndexes: vi.fn(),
  batchResultIndexes: vi.fn(),
  campaignIndexes: vi.fn(),
}));

vi.mock('mongodb', () => ({
  MongoClient: class {
    constructor() {
      this.close = vi.fn().mockResolvedValue(undefined);
      this.connect = mongo.connect;
      mongo.clients.push(this);
    }

    db() {
      return {
        collection: name => ({
          createIndexes: { requests: mongo.requestIndexes, errors: mongo.errorIndexes, announcements: mongo.announcementIndexes, users: mongo.userIndexes, notification_delivery_receipts: mongo.notificationIndexes, batch_execution_results: mongo.batchResultIndexes, batch_execution_receipts: mongo.batchResultIndexes, announcement_delivery_receipts: mongo.campaignIndexes }[name],
        }),
      };
    }
  },
}));

vi.mock('../../src/config.js', () => ({
  config: { mongodbUri: 'mongodb://test', mongodbName: 'test' },
}));

describe('database client lifecycle', () => {
  beforeEach(async () => {
    vi.resetModules();
    mongo.clients.length = 0;
    mongo.connect.mockReset().mockResolvedValue(undefined);
    mongo.requestIndexes.mockReset().mockResolvedValue(undefined);
    mongo.errorIndexes.mockReset().mockResolvedValue(undefined);
    mongo.announcementIndexes.mockReset().mockResolvedValue(undefined);
    mongo.userIndexes.mockReset().mockResolvedValue(undefined);
    mongo.notificationIndexes.mockReset().mockResolvedValue(undefined);
    mongo.batchResultIndexes.mockReset().mockResolvedValue(undefined);
    mongo.campaignIndexes.mockReset().mockResolvedValue(undefined);
  });

  it('closes a failed connection and retries on the next request', async () => {
    const connectFailure = new Error('fixture connection failed');
    mongo.connect.mockRejectedValueOnce(connectFailure);
    const { getDb } = await import('../../src/db/client.js');
    await expect(getDb()).rejects.toBe(connectFailure);
    expect(mongo.clients).toHaveLength(1);
    expect(mongo.clients[0].close).toHaveBeenCalledOnce();
    await expect(getDb()).resolves.toBeDefined();
    expect(mongo.clients).toHaveLength(2);
  });

  it('keeps the connection usable when optional telemetry indexes fail', async () => {
    const { getDb, ensureTelemetryIndexes } = await import('../../src/db/client.js');
    const db = await getDb();
    expect(mongo.requestIndexes).not.toHaveBeenCalled();
    expect(mongo.errorIndexes).not.toHaveBeenCalled();
    mongo.requestIndexes.mockRejectedValueOnce(new Error('fixture permission denied'));
    await expect(ensureTelemetryIndexes()).resolves.toEqual(['requests']);
    expect(mongo.errorIndexes).toHaveBeenCalledWith(expect.any(Array), { maxTimeMS: 5000 });
    expect(mongo.notificationIndexes).toHaveBeenCalledWith([{ key: { expires_at: 1 }, expireAfterSeconds: 0 }], { maxTimeMS: 5000 });
    expect(mongo.userIndexes).toHaveBeenCalledWith([{ key: { referred_by: 1, created_at: -1, _id: -1 } }], { maxTimeMS: 5000 });
    expect(mongo.announcementIndexes).toHaveBeenCalledWith([
      { key: { created_at: -1, _id: -1 } },
      { key: { target_audience: 1, created_at: -1, _id: -1 } },
      { key: { 'campaign.state': 1, 'campaign.next_run_at': 1, _id: 1 } },
    ], { maxTimeMS: 5000 });
    expect(mongo.campaignIndexes).toHaveBeenCalledWith([{ key: { campaign_id: 1, phase: 1 } }], { maxTimeMS: 5000 });
    await expect(getDb()).resolves.toBe(db);
    expect(mongo.clients).toHaveLength(1);
    expect(mongo.clients[0].close).not.toHaveBeenCalled();
  });

  it('shares the same connection while a telemetry index is pending', async () => {
    const { getDb, ensureTelemetryIndexes } = await import('../../src/db/client.js');
    let complete;
    mongo.requestIndexes.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const pending = ensureTelemetryIndexes();
    const [first, second] = await Promise.all([getDb(), getDb()]);
    expect(first).toBe(second);
    expect(mongo.clients).toHaveLength(1);
    expect(mongo.requestIndexes).toHaveBeenCalledOnce();
    complete();
    await expect(pending).resolves.toEqual([]);
  });
});
