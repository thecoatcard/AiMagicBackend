import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mongoClient, db, collection, updateMany, close } = vi.hoisted(() => {
  const updateMany = vi.fn();
  const collection = vi.fn(() => ({ updateMany }));
  const db = vi.fn(() => ({ collection }));
  const close = vi.fn();
  const mongoClient = vi.fn(function () { return { db, close }; });
  return { mongoClient, db, collection, updateMany, close };
});
vi.mock('mongodb', () => ({ MongoClient: mongoClient }));

const credentialId = '11111111-1111-4111-8111-111111111111';
const activeProviderKeys = { owner: 'platform', kind: 'provider_api_key', state: 'active' };
const database = 'gateway_product_script_fixture';
let originalArgv;
let originalExitCode;
let stdout;
let stderr;

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  updateMany.mockReset();
  vi.stubEnv('MONGODB_URI', 'mongodb://fixture.invalid:27017');
  vi.stubEnv('MONGODB_NAME', database);
  originalArgv = process.argv;
  originalExitCode = process.exitCode;
  stdout = vi.spyOn(console, 'info').mockImplementation(() => {});
  stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  process.argv = originalArgv;
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function run(...args) {
  process.argv = [...originalArgv.slice(0, 2), ...args];
  await import('../../scripts/add-gateway-product.js');
}

describe('add-gateway-product CLI', () => {
  it('adds api idempotently to active platform provider keys and prints the modified count', async () => {
    updateMany.mockResolvedValueOnce({ acknowledged: true, matchedCount: 5, modifiedCount: 3 });
    await run('api');
    expect(db).toHaveBeenCalledWith(database);
    expect(collection).toHaveBeenCalledWith('credentials');
    expect(updateMany).toHaveBeenCalledExactlyOnceWith(
      activeProviderKeys, { $addToSet: { 'scope.products': 'api' } }, { writeConcern: { w: 'majority' } },
    );
    expect(stdout).toHaveBeenCalledExactlyOnceWith('3');
    expect(stderr).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it('accepts 101 repeated credential arguments and de-duplicates the selected IDs', async () => {
    const secondId = '22222222-2222-4222-8222-222222222222';
    const ids = [...Array(100).fill(credentialId), secondId];
    updateMany.mockResolvedValueOnce({ acknowledged: true, modifiedCount: 0 });
    await run('api', ...ids.flatMap(id => ['--credential', id]));
    expect(updateMany).toHaveBeenCalledExactlyOnceWith(
      { ...activeProviderKeys, credential_id: { $in: [credentialId, secondId] } },
      { $addToSet: { 'scope.products': 'api' } },
      { writeConcern: { w: 'majority' } },
    );
    expect(stdout).toHaveBeenCalledExactlyOnceWith('0');
  });

  it.each([
    [],
    ['API'],
    ['unknown'],
    ['api', 'extra'],
    ['api', '--credential'],
    ['api', '--credential', 'not-a-uuid'],
  ])('rejects invalid command arguments before opening MongoDB (%#)', async (...args) => {
    await run(...args);
    expect(mongoClient).not.toHaveBeenCalled();
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledOnce();
    expect(process.exitCode).toBe(1);
  });

  it('requires explicit MongoDB configuration before opening a client', async () => {
    vi.stubEnv('MONGODB_NAME', undefined);
    await run('api');
    expect(mongoClient).not.toHaveBeenCalled();
    expect(stdout).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('keeps database failure details out of output', async () => {
    updateMany.mockRejectedValueOnce(new Error('private fixture connection details'));
    await run('api');
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledOnce();
    expect(stderr.mock.calls.flat().join(' ')).not.toContain('private fixture connection details');
    expect(process.exitCode).toBe(1);
    expect(close).toHaveBeenCalledOnce();
  });
});
