import { describe, expect, it, vi } from 'vitest';
import { runBatchExecutionOnce } from '../../src/queue/batchExecution.js';

function fixture() {
  const claims = new Map();
  const results = new Map();
  const job = {
    id: 'fixture-1', attemptsStarted: 1, attemptsMade: 0,
    data: { userEmail: 'batch@example.invalid', batchId: 'fake-batch', requestId: 'fixture-1', prompt: 'A synthetic fixture' },
  };
  const store = {
    claimBatchExecution: vi.fn(async (id, payload_hash) => {
      if (claims.has(id)) return { created: false, record: claims.get(id) };
      const record = { _id: id, payload_hash, state: 'dispatching' };
      claims.set(id, record);
      return { created: true, record };
    }),
    readBatchExecutionResult: vi.fn(async record => results.get(record._id) ?? null),
    saveBatchExecutionResult: vi.fn(async (record, result) => { results.set(record._id, result); }),
    finishBatchExecution: vi.fn(async (record, state) => { record.state = state; }),
  };
  const result = { request_id: 'fixture-1', text: 'synthetic result' };
  const dispatch = vi.fn(async () => result);
  const run = (input = job) => runBatchExecutionOnce(input, dispatch, { store });
  return { job, store, result, dispatch, run, results };
}

describe('batch execution receipts', () => {
  it('recovers a durable output after the finish acknowledgement is lost', async () => {
    const { job, store, result, dispatch, run } = fixture();
    store.finishBatchExecution.mockRejectedValueOnce(new Error('Lost acknowledgement'));
    await expect(run()).resolves.toEqual(result);
    await expect(run({ ...job, attemptsStarted: 2 })).resolves.toEqual(result);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(store.saveBatchExecutionResult).toHaveBeenCalledOnce();
  });

  it('rejects concurrent execution while the original attempt remains pending', async () => {
    const { job, dispatch, result, run } = fixture();
    let finish;
    dispatch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const first = run();
    await expect(run({ ...job, attemptsStarted: 2 })).rejects.toMatchObject({
      code: 'BATCH_EXECUTION_UNCONFIRMED', allowBatchRefund: false,
    });
    finish(result);
    await expect(first).resolves.toEqual(result);
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it('does not dispatch a pre-receipt stall or retry', async () => {
    const { job, dispatch, run, store } = fixture();
    await expect(run({ ...job, attemptsStarted: 2 })).rejects.toMatchObject({ code: 'BATCH_EXECUTION_UNCONFIRMED' });
    expect(store.finishBatchExecution).toHaveBeenCalledWith(expect.any(Object), 'unconfirmed');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('records a refund outbox item with a confirmed rejection only on the initial execution', async () => {
    const { job, store, dispatch, run } = fixture();
    dispatch.mockResolvedValueOnce({ error: 'Fixture rejected', httpStatus: 400 });
    await expect(run()).rejects.toMatchObject({ code: 'BATCH_PROVIDER_FAILED', allowBatchRefund: false });
    expect(store.finishBatchExecution).toHaveBeenCalledExactlyOnceWith(expect.any(Object), 'failed',
      expect.objectContaining({ batchId: job.data.batchId, requestId: job.data.requestId, userEmail: job.data.userEmail }));
    await expect(run({ ...job, attemptsStarted: 2 })).rejects.toMatchObject({
      code: 'BATCH_ALREADY_FAILED', allowBatchRefund: false,
    });
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it.each([408, 499, 503])('does not refund or repeat an unconfirmed HTTP %s', async httpStatus => {
    const { dispatch, run } = fixture();
    dispatch.mockResolvedValueOnce({ error: 'Fixture outcome not confirmed', httpStatus });
    for (let i = 0; i < 2; i++) await expect(run()).rejects.toMatchObject({
      code: 'BATCH_EXECUTION_UNCONFIRMED', allowBatchRefund: false,
    });
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it('does not enqueue a refund when an explicit deadline code accompanies a 4xx', async () => {
    const { dispatch, run, store } = fixture();
    dispatch.mockResolvedValueOnce({ error: 'fixture deadline', code: 'DEADLINE_EXCEEDED', httpStatus: 429 });
    await expect(run()).rejects.toMatchObject({ code: 'BATCH_EXECUTION_UNCONFIRMED' });
    expect(store.finishBatchExecution).toHaveBeenCalledExactlyOnceWith(expect.any(Object), 'unconfirmed');
  });

  it('does not claim or run mismatched job identifiers', async () => {
    const { job, store, dispatch, run } = fixture();
    await expect(run({ ...job, id: 'fixture-2' })).rejects.toMatchObject({ code: 'BATCH_IDENTITY_UNAVAILABLE' });
    expect(store.claimBatchExecution).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('does not retrieve an output for a changed payload or run again after expiry', async () => {
    const { job, store, results, dispatch, run } = fixture();
    await run();
    await expect(run({ ...job, data: { ...job.data, prompt: 'Changed fixture' } })).rejects.toMatchObject({
      code: 'BATCH_EXECUTION_UNCONFIRMED',
    });
    expect(store.readBatchExecutionResult).not.toHaveBeenCalled();
    results.clear();
    await expect(run()).rejects.toMatchObject({ code: 'BATCH_RESULT_EXPIRED' });
    expect(dispatch).toHaveBeenCalledOnce();
  });
});
