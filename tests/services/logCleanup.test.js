import { describe, expect, it, vi } from 'vitest';
import { createLogCleanup } from '../../src/services/logCleanup.js';

const NOW = Date.parse('2026-12-18T00:00:00Z');
const CUTOFF = new Date(NOW - 15 * 86_400_000);

function collection(rows) {
  const toArray = vi.fn().mockResolvedValue(rows);
  const limit = vi.fn().mockReturnValue({ toArray });
  const sort = vi.fn().mockReturnValue({ limit });
  const find = vi.fn().mockReturnValue({ sort });
  const deleteMany = vi.fn().mockImplementation(async filter => ({
    acknowledged: true, deletedCount: filter._id.$in.length,
  }));
  return { find, sort, limit, toArray, deleteMany };
}

function setup(requests, errors, isStopping) {
  const db = { collection: vi.fn(name => ({ requests, errors })[name]) };
  const getDb = vi.fn().mockResolvedValue(db);
  const log = { info: vi.fn(), error: vi.fn() };
  const run = createLogCleanup({ getDb, log, now: () => NOW, isStopping });
  return { run, db, getDb, log };
}

describe('legacy log retention scheduler', () => {
  it('limits each collection to ten 500-row pages and rechecks age before deleting', async () => {
    const ids = Array.from({ length: 500 }, (_, i) => i);
    const requests = collection(ids.map(_id => ({ _id })));
    const errors = collection([{ _id: 'expired-error' }]);
    const { run, db, log } = setup(requests, errors);
    await run();
    expect(db.collection.mock.calls).toEqual([['requests'], ['errors']]);
    expect(requests.find).toHaveBeenCalledTimes(10);
    expect(requests.limit.mock.calls).toEqual(Array.from({ length: 10 }, () => [500]));
    expect(requests.deleteMany).toHaveBeenCalledTimes(10);
    expect(requests.deleteMany).toHaveBeenCalledWith(
      { _id: { $in: ids }, created_at: { $lt: CUTOFF } }, { timeoutMS: 5000 },
    );
    expect(errors.deleteMany).toHaveBeenCalledOnce();
    expect(errors.deleteMany).toHaveBeenCalledWith(
      { _id: { $in: ['expired-error'] }, timestamp: { $lt: CUTOFF } }, { timeoutMS: 5000 },
    );
    expect(log.info).toHaveBeenCalledWith({ requests: 5000, errors: 1 }, expect.any(String));
  });

  it('allows one scan at a time and never deletes after shutdown starts', async () => {
    let finish;
    let stopping = false;
    const requests = collection([]);
    requests.toArray.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const errors = collection([]);
    const { run, getDb } = setup(requests, errors, () => stopping);
    const first = run();
    await run();
    expect(getDb).toHaveBeenCalledOnce();
    stopping = true;
    finish([{ _id: 'old' }]);
    await first;
    expect(requests.deleteMany).not.toHaveBeenCalled();
    expect(errors.deleteMany).not.toHaveBeenCalled();
  });

  it('does not suppress the other collection or claim unconfirmed deletes succeeded', async () => {
    const requests = collection([{ _id: 'old' }]);
    requests.deleteMany.mockResolvedValue({ acknowledged: false });
    const errors = collection([{ _id: 'error' }]);
    const { run, log } = setup(requests, errors);
    await run();
    expect(log.error).toHaveBeenCalledWith({ collection: 'requests' }, expect.any(String));
    expect(log.info).toHaveBeenCalledWith({ requests: null, errors: 1 }, expect.any(String));
  });
});
