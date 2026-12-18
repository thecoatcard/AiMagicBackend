import { beforeEach, expect, it, vi } from 'vitest';
const store = vi.hoisted(() => ({ insertOne: vi.fn(), findOne: vi.fn() }));
vi.mock('../../src/db/client.js', () => ({ getDb: async () => ({ collection: () => store }) }));
import { appendLiveCheckpoint } from '../../src/db/gatewayLiveSessions.js';

const input = { sessionId: 'fixture-session', attemptId: 'fixture-attempt', sequence: 1,
  occurredAt: new Date('2026-12-18T00:00:00Z'), usage: { source: 'estimated', audioOutputBytes: 4_800 } };
const stored = { _id: 'live-checkpoint:fixture-attempt:1', session_id: input.sessionId, attempt_id: input.attemptId,
  sequence: 1, occurred_at: input.occurredAt, usage: { source: 'estimated', audio_output_bytes: 4_800 } };

beforeEach(() => {
  vi.resetAllMocks();
  store.insertOne.mockRejectedValue(Object.assign(new Error('fixture duplicate'), { code: 11000 }));
});

it('acknowledges a duplicate checkpoint only when the majority-confirmed snapshot matches exactly', async () => {
  store.findOne.mockResolvedValue(stored);
  await expect(appendLiveCheckpoint(input)).resolves.toEqual({ status: 'replayed' });
  expect(store.findOne).toHaveBeenCalledWith({ _id: stored._id },
    expect.objectContaining({ readConcern: { level: 'majority' }, readPreference: 'primary' }));
});

it('rejects an otherwise matching sequence that carries different counters or is not yet confirmed', async () => {
  store.findOne.mockResolvedValueOnce(stored).mockResolvedValueOnce(null);
  await expect(appendLiveCheckpoint({ ...input, usage: { source: 'estimated', audioOutputBytes: 9_600 } }))
    .rejects.toMatchObject({ code: 'LIVE_CHECKPOINT_CONFLICT' });
  await expect(appendLiveCheckpoint(input)).rejects.toThrow('replay was not confirmed');
});
