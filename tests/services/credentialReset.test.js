import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mock = vi.hoisted(() => ({
  connect: vi.fn(), remove: vi.fn(), backup: vi.fn(), redisCreated: vi.fn(), redisDelete: vi.fn(),
}));
vi.mock('dotenv/config', () => ({}));
vi.mock('node:fs', async orig => ({ ...await orig(), writeFileSync: mock.backup }));
vi.mock('mongodb', () => ({ MongoClient: class {
  connect = mock.connect;
  async close() {}
  db() { return { collection: () => ({
    countDocuments: async () => 1,
    deleteMany: mock.remove, deleteOne: mock.remove,
    find: () => ({ toArray: async () => [{ ciphertext: 'fixture' }] }),
  }) }; }
} }));
vi.mock('ioredis', () => ({ default: class {
  constructor(url) { mock.redisCreated(url); }
  on() {}
  async connect() {}
  async exists() { return 1; }
  async scan() { return ['0', []]; }
  del = mock.redisDelete;
  disconnect() {}
} }));

const originalArgv = process.argv;
const originalExit = process.exitCode;
beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubEnv('MONGODB_URI', 'mongodb://127.0.0.1:1');
  vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:1');
  vi.stubEnv('REDIS_URLS', '');
  for (const name of Object.keys(process.env)) if (name.startsWith('REDIS_URL_')) vi.stubEnv(name, '');
  process.argv = [originalArgv[0], 'reset-keys-and-models.mjs', '--apply'];
  process.exitCode = undefined;
  mock.remove.mockResolvedValue({ deletedCount: 1 });
});
afterEach(() => {
  process.argv = originalArgv;
  process.exitCode = originalExit;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('reset CLI with fake stores', () => {
  it('does not reach Redis if MongoDB connect fails', async () => {
    mock.connect.mockRejectedValueOnce(new Error('offline fixture'));
    await import('../../reset-keys-and-models.mjs');
    expect(process.exitCode).toBe(1);
    expect(mock.redisCreated).not.toHaveBeenCalled();
  });
  it('does not reach Redis after partial MongoDB deletion', async () => {
    mock.remove.mockResolvedValueOnce({ deletedCount: 1 }).mockRejectedValueOnce(new Error('write failed'));
    await import('../../reset-keys-and-models.mjs');
    expect(process.exitCode).toBe(1);
    expect(mock.remove).toHaveBeenCalledTimes(2);
    expect(mock.redisCreated).not.toHaveBeenCalled();
  });
  it('requires a new backup and stops before changing either store if the backup exists', async () => {
    process.argv.push('--backup', 'fixture.json');
    mock.backup.mockImplementationOnce(() => { throw Object.assign(new Error('exists'), { code: 'EEXIST' }); });
    await import('../../reset-keys-and-models.mjs');
    expect(mock.backup).toHaveBeenCalledWith('fixture.json', expect.any(String), { flag: 'wx', mode: 0o600 });
    expect(process.exitCode).toBe(1);
    expect(mock.remove).not.toHaveBeenCalled();
    expect(mock.redisCreated).not.toHaveBeenCalled();
  });
  it('only counts in dry run', async () => {
    process.argv.pop();
    await import('../../reset-keys-and-models.mjs');
    expect(mock.redisCreated).toHaveBeenCalledOnce();
    expect(mock.remove).not.toHaveBeenCalled();
    expect(mock.redisDelete).not.toHaveBeenCalled();
  });
  it('only applies Redis deletion after all Mongo writes succeed', async () => {
    await import('../../reset-keys-and-models.mjs');
    expect(mock.remove).toHaveBeenCalledTimes(3);
    expect(mock.redisDelete).toHaveBeenCalledOnce();
    expect(mock.remove.mock.invocationCallOrder.at(-1)).toBeLessThan(mock.redisDelete.mock.invocationCallOrder[0]);
  });
});
