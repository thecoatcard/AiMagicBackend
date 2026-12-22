import { ObjectId } from 'mongodb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { mongoClient, db, close } = vi.hoisted(() => {
  const db = vi.fn();
  const close = vi.fn();
  const mongoClient = vi.fn(function () { return { db, close }; });
  return { mongoClient, db, close };
});
vi.mock('mongodb', async importOriginal => ({ ...await importOriginal(), MongoClient: mongoClient }));

const database = 'retention_purge_fixture';
const requests = 'gateway_requests';
const attempts = 'gateway_provider_attempts';
const usage = 'gateway_usage_events';
const timestamp = new Date('2023-01-01T00:00:00.000Z');
const after = new Date('2023-01-02T00:00:00.000Z');
const id = n => new ObjectId(String(n).padStart(24, '0'));
const key = value => value instanceof ObjectId ? value.toHexString() : value instanceof Date ? value.getTime() : value;
const same = (a, b) => (a instanceof Date) === (b instanceof Date) &&
  (a instanceof ObjectId) === (b instanceof ObjectId) && key(a) === key(b);

function matches(row, query) {
  return Object.entries(query).every(([field, condition]) => {
    if (field === '$and') return condition.every(clause => matches(row, clause));
    if (field === '$or') return condition.some(clause => matches(row, clause));
    const value = row[field];
    if (condition && Object.hasOwn(condition, '$in')) return condition.$in.some(item => same(value, item));
    if (condition && Object.hasOwn(condition, '$lt')) return value instanceof Date && key(value) < key(condition.$lt);
    if (condition && Object.hasOwn(condition, '$gt')) {
      // Mongo comparison predicates are type-bracketed; a string cannot stand in for a BSON ObjectId.
      return (value instanceof ObjectId) === (condition.$gt instanceof ObjectId) && key(value) > key(condition.$gt);
    }
    return same(value, condition);
  });
}

let rows;
let find;
let deleteMany;
let stdout;
let stderr;
let originalArgv;
let originalExitCode;

const request = (name, numericId, state = 'SUCCEEDED', updated_at = timestamp) => ({
  _id: id(numericId), request_id: name, state, updated_at,
});

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv('MONGODB_URI', 'mongodb://fixture.invalid:27017');
  vi.stubEnv('MONGODB_NAME', database);
  originalArgv = process.argv;
  originalExitCode = process.exitCode;
  stdout = vi.spyOn(console, 'info').mockImplementation(() => {});
  stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
  rows = {
    [requests]: [request('protected-1', 1), request('protected-2', 2), request('delete-first', 3),
      request('delete-second', 4, 'FAILED', after), request('never-terminal', 5, 'UNRESOLVED'),
      request('too-recent', 6, 'SUCCEEDED', new Date())],
    [attempts]: [{ _id: id(1), request_id: 'protected-1', state: 'STARTED', updated_at: timestamp },
      { _id: id(2), request_id: 'protected-2', state: 'UNRESOLVED', updated_at: timestamp }],
    [usage]: [{ _id: 'usage-1', occurred_at: timestamp, status: 'SUCCEEDED' },
      { _id: 'usage-2', occurred_at: timestamp, status: 'FAILED' }],
  };
  find = vi.fn((name, query) => {
    const selected = (rows[name] ?? []).filter(row => matches(row, query));
    return {
      toArray: async () => selected,
      sort: fields => {
        const sorts = Object.keys(fields);
        selected.sort((a, b) => {
          for (const field of sorts) {
            if (key(a[field]) < key(b[field])) return -1;
            if (key(a[field]) > key(b[field])) return 1;
          }
          return 0;
        });
        return { limit: limit => ({ toArray: async () => selected.slice(0, limit) }) };
      },
    };
  });
  deleteMany = vi.fn(async (name, query) => {
    const existing = rows[name] ?? [];
    rows[name] = existing.filter(row => !matches(row, query));
    return { acknowledged: true, deletedCount: existing.length - rows[name].length };
  });
  db.mockImplementation(() => ({ databaseName: database, collection: name => ({
    find: (...args) => find(name, ...args),
    deleteMany: (...args) => deleteMany(name, ...args),
  }) }));
});

afterEach(() => {
  process.argv = originalArgv;
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function run(...args) {
  vi.resetModules();
  stdout.mockClear();
  stderr.mockClear();
  process.argv = [...originalArgv.slice(0, 2), '--database', database, '--page-size', '1', '--max-pages', '1', ...args];
  await import('../../scripts/purge-gateway-records.js');
  return stdout.mock.calls.length ? JSON.parse(stdout.mock.calls[0][0]) : null;
}

it('keeps the existing default dry run with counts only', async () => {
  expect(await run()).toMatchObject({ mode: 'dry-run', collections: {
    [requests]: { scanned: 1, eligible: 0, protected: 1, deleted: 0, exhausted: false },
  } });
  expect(JSON.parse(stdout.mock.calls[0][0])).not.toHaveProperty('resumeToken');
  expect(deleteMany).not.toHaveBeenCalled();
});

it('resumes past a protected prefix, preserves ObjectId/string ties and starts a fresh sweep when told', async () => {
  let report = await run('--apply', '--resume', 'start');
  expect(report.collections[requests]).toMatchObject({ scanned: 1, protected: 1, deleted: 0 });
  expect(report.collections[usage].deleted).toBe(1);
  report = await run('--apply', '--resume', report.resumeToken);
  expect(report.collections[requests]).toMatchObject({ scanned: 1, protected: 1, deleted: 0 });
  expect(report.collections[usage].deleted).toBe(1);
  expect(find.mock.calls.some(([name, query]) => name === requests && query.$and?.[1].$or[1]._id.$gt instanceof ObjectId)).toBe(true);
  expect(find.mock.calls.some(([name, query]) => name === usage && query.$and?.[1].$or[1]._id.$gt === 'usage-1')).toBe(true);
  report = await run('--apply', '--resume', report.resumeToken);
  expect(report.collections[requests]).toMatchObject({ scanned: 1, protected: 0, deleted: 1 });
  expect(report.collections[usage].exhausted).toBe(true);
  const usageReads = find.mock.calls.filter(([name]) => name === usage).length;
  report = await run('--apply', '--resume', report.resumeToken);
  expect(report.collections[requests]).toMatchObject({ scanned: 1, protected: 0, deleted: 1 });
  expect(find.mock.calls.filter(([name]) => name === usage)).toHaveLength(usageReads);
  report = await run('--apply', '--resume', report.resumeToken);
  expect(report.resumeToken).toBeNull();
  expect(rows[requests].map(row => row.request_id)).toEqual(['protected-1', 'protected-2', 'never-terminal', 'too-recent']);

  rows[attempts][0].state = 'SUCCEEDED';
  report = await run('--apply', '--resume', 'start');
  expect(report.collections[requests].deleted).toBe(1);
  expect(rows[requests].map(row => row.request_id)).toEqual(['protected-2', 'never-terminal', 'too-recent']);
});

it.each(['cross-mode', 'wrong database', 'unexpected collection', 'malformed date', 'query object', 'out-of-retention timestamp', 'garbage'])(
  'rejects a %s token before any reads or deletes', async kind => {
    const preview = await run('--resume', 'start');
    const token = JSON.parse(Buffer.from(preview.resumeToken, 'base64url').toString('utf8'));
    if (kind === 'wrong database') token.database = 'different-db';
    if (kind === 'unexpected collection') token.positions.unexpected = null;
    if (kind === 'malformed date') token.positions[requests].at = '2023-02-30T00:00:00.000Z';
    if (kind === 'query object') token.positions[usage].id = { $gt: '' };
    if (kind === 'out-of-retention timestamp') token.positions[requests].at = new Date().toISOString();
    const supplied = kind === 'garbage' ? 'not-a-token!' : Buffer.from(JSON.stringify(token)).toString('base64url');
    find.mockClear();
    deleteMany.mockClear();
    const args = kind === 'cross-mode' ? ['--apply'] : [];
    expect(await run(...args, '--resume', supplied)).toBeNull();
    expect(stderr).toHaveBeenCalledOnce();
    expect(find).not.toHaveBeenCalled();
    expect(deleteMany).not.toHaveBeenCalled();
  },
);
