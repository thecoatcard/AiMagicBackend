import { describe, expect, it } from 'vitest';
import { createInMemoryChatRunState, RUN_TTL_MS } from '../../src/db/chatRunState.js';

const OWNER = { userId: 'user-a', workspaceId: 'ws-a' };
const INPUT = { idempotencyKey: 'client-key', requestDigest: 'a'.repeat(64), prompt: 'private' };
const setup = () => {
  let now = 10_000;
  const store = createInMemoryChatRunState({ clock: () => now });
  return { store, advance: (delta) => { now += delta; } };
};

describe('background chat run state reference contract', () => {
  it('replays same scoped request, detects changed request, and redacts receipt', () => {
    const { store } = setup();
    const first = store.create(OWNER, INPUT);
    expect(first.outcome).toBe('created');
    expect(Object.keys(first.receipt).sort()).toEqual(
      ['runId', 'state', 'revision', 'createdAt', 'updatedAt', 'expiresAt'].sort(),
    );
    expect(store.create(OWNER, INPUT)).toEqual({ outcome: 'replayed', receipt: first.receipt });
    expect(store.create(OWNER, { ...INPUT, requestDigest: 'b'.repeat(64) })).toEqual({ outcome: 'conflict' });
  });

  it.each([
    { ...OWNER, userId: 'user-b' },
    { ...OWNER, workspaceId: 'ws-b' },
  ])('isolates every ownership component: %o', (other) => {
    const { store } = setup();
    const { receipt: { runId } } = store.create(OWNER, INPUT);
    expect(store.get(other, runId)).toBeNull();
    expect(store.transition(other, runId, { command: 'cancel', expectedRevision: 0 })).toEqual({ outcome: 'not_found' });
    expect(store.create(other, INPUT).receipt.runId).not.toBe(runId);
  });

  it('cancels queued work without starting it', () => {
    const { store } = setup();
    const { receipt: { runId } } = store.create(OWNER, INPUT);
    const move = (command, expectedRevision) => store.transition(OWNER, runId, { command, expectedRevision });
    expect(move('cancel', 0)).toMatchObject({ outcome: 'applied', receipt: { state: 'cancelled', revision: 1 } });
    expect(move('start', 0).outcome).toBe('conflict');
    expect(move('start', 1).outcome).toBe('invalid_transition');
  });

  it('requires acknowledgment before claiming a running cancellation completed', () => {
    const { store } = setup();
    const { receipt: { runId } } = store.create(OWNER, INPUT);
    const move = (command, expectedRevision) => store.transition(OWNER, runId, { command, expectedRevision });
    expect(move('start', 0)).toMatchObject({ outcome: 'applied', receipt: { state: 'running' } });
    expect(move('cancel', 1)).toMatchObject({ outcome: 'applied', receipt: { state: 'cancel_requested' } });
    expect(move('succeed', 1).outcome).toBe('conflict');
    expect(move('succeed', 2).outcome).toBe('invalid_transition');
    expect(move('acknowledge_cancel', 2)).toMatchObject({ outcome: 'applied', receipt: { state: 'cancelled' } });
  });

  it.each([['succeed', 'succeeded'], ['fail', 'failed']])('keeps terminal %s receipts immutable', (command, state) => {
    const { store, advance } = setup();
    const { receipt: { runId } } = store.create(OWNER, INPUT);
    const move = (cmd, expectedRevision) => store.transition(OWNER, runId, { command: cmd, expectedRevision });
    move('start', 0);
    expect(move(command, 1)).toMatchObject({ outcome: 'applied', receipt: { state } });
    expect(move('cancel', 2).outcome).toBe('invalid_transition');
    advance(RUN_TTL_MS);
    expect(store.get(OWNER, runId).state).toBe(state);
  });

  it('blocks changes at the exact deadline, retains replay identity, and purges deterministically', () => {
    const { store, advance } = setup();
    const { receipt: { runId } } = store.create(OWNER, INPUT);
    advance(RUN_TTL_MS);
    expect(store.get(OWNER, runId).state).toBe('expired');
    expect(store.transition(OWNER, runId, { command: 'start', expectedRevision: 0 }).outcome).toBe('expired');
    expect(store.create(OWNER, INPUT)).toMatchObject({ outcome: 'replayed', receipt: { runId, state: 'expired' } });
    expect(store.purgeExpired()).toBe(0);
    advance(RUN_TTL_MS);
    expect(store.get(OWNER, runId)).toBeNull();
    expect(store.purgeExpired()).toBe(1);
    expect(store.create(OWNER, INPUT).receipt.runId).not.toBe(runId);
  });

  it('fails closed on invalid scope and commands', () => {
    const { store } = setup();
    expect(() => store.create({ ...OWNER, userId: {} }, INPUT)).toThrow(TypeError);
    expect(() => store.create(OWNER, { ...INPUT, requestDigest: 'a'.repeat(63) })).toThrow(TypeError);
    const { receipt: { runId } } = store.create(OWNER, INPUT);
    expect(() => store.transition(OWNER, runId, { command: '__proto__', expectedRevision: 0 })).toThrow(TypeError);
    expect(() => store.transition(OWNER, runId, { command: 'start', expectedRevision: -1 })).toThrow(TypeError);
  });
});
