import { beforeEach, describe, expect, it, vi } from 'vitest';

const mongo = vi.hoisted(() => ({
  clients: [],
  requestIndexes: vi.fn(),
  errorIndexes: vi.fn(),
}));

vi.mock('mongodb', () => ({
  MongoClient: class {
    constructor() {
      this.close = vi.fn().mockResolvedValue(undefined);
      this.connect = vi.fn().mockResolvedValue(this);
      mongo.clients.push(this);
    }

    db() {
      return {
        collection: name => ({
          createIndexes: name === 'requests' ? mongo.requestIndexes : mongo.errorIndexes,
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
    mongo.requestIndexes.mockReset().mockResolvedValue(undefined);
    mongo.errorIndexes.mockReset().mockResolvedValue(undefined);
  });

  it('closes a connected client when mandatory index creation fails and permits retry', async () => {
    const indexFailure = new Error('index creation failed');
    mongo.requestIndexes.mockRejectedValueOnce(indexFailure);
    const { getDb } = await import('../../src/db/client.js');

    await expect(getDb()).rejects.toBe(indexFailure);
    expect(mongo.clients).toHaveLength(1);
    expect(mongo.clients[0].close).toHaveBeenCalledOnce();

    await expect(getDb()).resolves.toBeDefined();
    expect(mongo.clients).toHaveLength(2);
  });
});
