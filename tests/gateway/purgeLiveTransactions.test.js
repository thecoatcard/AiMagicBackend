import { expect, it, vi } from 'vitest';
import { purgeExpiredGatewayRecords } from '../../src/gateway/purgeExpiredGatewayRecords.js';

const now = new Date('2027-01-01T00:00:00Z');
const row = { _id: 'old-session', updated_at: new Date('2026-01-01T00:00:00Z') };
const cursor = rows => ({ sort: () => ({ limit: () => ({ toArray: async () => rows }) }), toArray: async () => rows });

function fixture({ parentWriteFailure, childWriteFailure, selected = [row], sessions = true } = {}) {
  const token = {};
  let committed = false;
  const parentDelete = vi.fn(async () => {
    if (parentWriteFailure) throw new Error('parent write failed');
    return { acknowledged: true, deletedCount: 1 };
  });
  const checkpointDelete = vi.fn(async () => {
    if (childWriteFailure) throw new Error('child write failed');
    return { acknowledged: true, deletedCount: 1 };
  });
  const liveFind = vi.fn((_query, options) => cursor(options.session === token ? selected : [row]));
  const withTransaction = vi.fn(async callback => {
    const result = await callback();
    committed = true;
    return result;
  });
  const db = {
    client: sessions ? { withSession: async fn => fn(token) } : {},
    collection: name => {
      if (name === 'gateway_live_sessions') return { find: liveFind, deleteMany: parentDelete };
      if (name === 'gateway_live_checkpoints') return { deleteMany: checkpointDelete };
      return { find: () => cursor([]) };
    },
  };
  // Preserve strict session identity across both reads and writes.
  token.withTransaction = withTransaction;
  return { db, token, parentDelete, checkpointDelete, liveFind, withTransaction, committed: () => committed };
}

it('deletes only confirmed parents and matching checkpoints in one bounded transaction', async () => {
  const f = fixture();
  await expect(purgeExpiredGatewayRecords(f.db, { now, apply: true })).resolves.toMatchObject({
    collections: { gateway_live_sessions: { eligible: 1, deleted: 1 } },
  });
  expect(f.withTransaction).toHaveBeenCalledWith(expect.any(Function), {
    readConcern: { level: 'snapshot' }, readPreference: 'primary', writeConcern: { w: 'majority' }, timeoutMS: 15_000,
  });
  expect(f.parentDelete).toHaveBeenCalledWith(expect.objectContaining({ _id: { $in: [row._id] } }), { session: f.token });
  expect(f.checkpointDelete).toHaveBeenCalledWith({ session_id: { $in: [row._id] } }, { session: f.token });
  expect(f.committed()).toBe(true);
});

it('does not delete any checkpoints after a failed parent write', async () => {
  const f = fixture({ parentWriteFailure: true });
  await expect(purgeExpiredGatewayRecords(f.db, { now, apply: true })).rejects.toThrow('parent write failed');
  expect(f.checkpointDelete).not.toHaveBeenCalled();
  expect(f.committed()).toBe(false);
});

it('does not commit a parent deletion if checkpoint deletion fails', async () => {
  const f = fixture({ childWriteFailure: true });
  await expect(purgeExpiredGatewayRecords(f.db, { now, apply: true })).rejects.toThrow('child write failed');
  expect(f.committed()).toBe(false);
});

it('keeps records that changed since the initial page was read', async () => {
  const f = fixture({ selected: [] });
  await expect(purgeExpiredGatewayRecords(f.db, { now, apply: true })).resolves.toMatchObject({
    collections: { gateway_live_sessions: { scanned: 1, deleted: 0 } },
  });
  expect(f.parentDelete).not.toHaveBeenCalled();
  expect(f.checkpointDelete).not.toHaveBeenCalled();
});

it('permits dry runs but never purges Live data without transaction support', async () => {
  const f = fixture({ sessions: false });
  await expect(purgeExpiredGatewayRecords(f.db, { now })).resolves.toMatchObject({ mode: 'dry-run' });
  await expect(purgeExpiredGatewayRecords(f.db, { now, apply: true })).rejects.toThrow('requires MongoDB transactions');
  expect(f.parentDelete).not.toHaveBeenCalled();
  expect(f.checkpointDelete).not.toHaveBeenCalled();
});