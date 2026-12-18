import { describe, expect, it, vi } from 'vitest';
import { runLiveTerminalRecoveryPage } from '../../../src/gateway/live/liveTerminalRecovery.js';

const session = '00000000-0000-4000-8000-000000000001';
const attempt = '00000000-0000-4000-8000-000000000002';
const credential = '00000000-0000-4000-8000-000000000003';
const time = new Date('2026-12-18T00:01:00Z');
const before = new Date(time.getTime() + 60_000);
const scope = { account_email: 'fixture@example.test', product: 'coatcard', operation: 'coatcard_live' };
const live = { _id: session, session_id: session, attempt_id: attempt, installation_id: 'fixture-installation', ...scope, updated_at: time };

function fixture(rows = [live]) {
  const toArray = vi.fn().mockResolvedValue(rows);
  const limit = vi.fn().mockReturnValue({ toArray });
  const sort = vi.fn().mockReturnValue({ limit });
  const records = {
    find: vi.fn().mockReturnValue({ sort }),
    updateOne: vi.fn().mockResolvedValue({ acknowledged: true, modifiedCount: 1 }),
  };
  const evidence = { findOne: vi.fn().mockResolvedValue({ status: 'SUCCEEDED', occurred_at: time, credential_id: credential }) };
  const admission = { findOne: vi.fn().mockResolvedValue({ _id: 'fixture' }) };
  const provider = { findOne: vi.fn().mockResolvedValue({ _id: 'fixture' }) };
  const db = { collection: vi.fn(name => ({
    gateway_live_sessions: records, gateway_usage_events: evidence,
    gateway_requests: admission, gateway_provider_attempts: provider,
  })[name]) };
  return { records, limit, evidence, admission, provider, loadDb: async () => db };
}

describe('stale Live terminal recovery', () => {
  it('uses one exact settled attempt and scoped admission to repair the still-open row', async () => {
    const f = fixture();
    await expect(runLiveTerminalRecoveryPage({ before, loadDb: f.loadDb, now: () => before.getTime() }))
      .resolves.toEqual({ nextCursor: null, counts: { reconciled: 1 } });
    expect(f.evidence.findOne).toHaveBeenCalledWith(expect.objectContaining({
      _id: 'attempt-final:' + attempt, request_id: session, attempt_id: attempt, ...scope,
      retry_planned: { $ne: true },
    }), expect.objectContaining({ readConcern: { level: 'majority' } }));
    expect(f.admission.findOne).toHaveBeenCalledWith(expect.objectContaining({
      request_id: session, installation_id: 'fixture-installation', ...scope, state: 'SUCCEEDED',
    }), expect.any(Object));
    expect(f.provider.findOne).toHaveBeenCalledWith({
      request_id: session, attempt_id: attempt, attempt_number: 1, credential_id: credential, state: 'SUCCEEDED',
    }, expect.any(Object));
    const { updated_at: _, ...binding } = live;
    expect(f.records.updateOne).toHaveBeenCalledWith({ ...binding, state: 'OPEN' }, { $set: {
      state: 'SUCCEEDED', close_reason: 'reconciled_terminal_usage', finished_at: time, updated_at: before,
    } }, expect.objectContaining({ writeConcern: { w: 'majority' } }));
  });

  it.each(['evidence', 'admission', 'provider'])('keeps the session OPEN until %s is durably present', async missing => {
    const f = fixture();
    f[missing].findOne.mockResolvedValue(null);
    await expect(runLiveTerminalRecoveryPage({ before, loadDb: f.loadDb })).resolves.toMatchObject({ counts: { pending: 1 } });
    expect(f.records.updateOne).not.toHaveBeenCalled();
  });

  it('does not begin another write after a stop and advances through a bounded page', async () => {
    const rows = Array.from({ length: 26 }, (_, i) => ({ ...live,
      _id: '00000000-0000-4000-8000-' + String(i + 10).padStart(12, '0'),
      session_id: '00000000-0000-4000-8000-' + String(i + 10).padStart(12, '0'),
    }));
    const f = fixture(rows);
    f.evidence.findOne.mockResolvedValue(null);
    const page = await runLiveTerminalRecoveryPage({ before, loadDb: f.loadDb });
    expect(f.limit).toHaveBeenCalledWith(26);
    expect(page).toEqual({ nextCursor: { id: rows[24]._id, updatedAt: time }, counts: { pending: 25 } });
    const controller = new AbortController();
    const pending = fixture();
    pending.provider.findOne.mockImplementationOnce(async () => { controller.abort(); return { _id: 'fixture' }; });
    await runLiveTerminalRecoveryPage({ before, signal: controller.signal, loadDb: pending.loadDb });
    expect(pending.records.updateOne).not.toHaveBeenCalled();
  });
});
