import Fastify from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { queueRoutes } from '../../src/routes/queue.js';

const owner = 'fixture-owner@example.test';
const other = 'other-owner@example.test';
const job = (id, state = 'failed') => ({
  id, getState: vi.fn().mockResolvedValue(state), retry: vi.fn().mockResolvedValue(undefined),
  remove: vi.fn().mockResolvedValue(undefined),
});
let app, queue, records;

beforeEach(async () => {
  records = new Map();
  const store = {
    readQueueOperation: async (id, actor) => {
      const record = records.get(id);
      return record?.actor === actor ? structuredClone(record) : null;
    },
    claimQueueOperation: async record => {
      if (records.has(record._id)) return { created: false, record: structuredClone(records.get(record._id)) };
      records.set(record._id, structuredClone(record));
      return { created: true, record: structuredClone(record) };
    },
    saveQueueOperation: async (id, actor, fields) => {
      const before = records.get(id);
      if (before?.actor !== actor || before.state !== 'running') throw new Error('fixture changed');
      records.set(id, { ...before, ...structuredClone(fields) });
    },
  };
  queue = { getFailed: vi.fn(), getCompleted: vi.fn(), getJob: vi.fn() };
  app = Fastify();
  app.decorateRequest('user', null);
  app.addHook('onRequest', async request => { request.user = { email: request.headers['x-fixture-email'] || owner }; });
  await app.register(queueRoutes, { bulkStore: store, bulkQueue: () => queue });
});
afterEach(() => app.close());

const call = (method, url, key = 'key-1', email = owner) => app.inject({
  method, url, headers: { 'idempotency-key': key, 'x-fixture-email': email },
});

it('reports mixed retry outcomes from a durable receipt and does not repeat operations', async () => {
  const [good, uncertain] = [job('a'), job('b')];
  uncertain.retry.mockRejectedValueOnce(new Error('private fixture detail'));
  queue.getFailed.mockResolvedValueOnce([good, uncertain]);
  const first = await call('POST', '/v1/queue/retry?limit=2');
  expect(first.statusCode).toBe(200);
  expect(first.json()).toMatchObject({
    retried: 1, state: 'partial', unconfirmed: 1, has_more: false,
    jobs: [{ job_id: 'a', outcome: 'applied' }, { job_id: 'b', outcome: 'unconfirmed' }],
  });
  expect(first.body).not.toContain('private fixture detail');
  const { status_url } = first.json();
  expect((await call('GET', status_url)).json()).toEqual(first.json());
  expect((await call('GET', status_url, 'key-1', other)).statusCode).toBe(404);
  expect((await call('POST', '/v1/queue/retry?limit=2')).json()).toEqual(first.json());
  expect((await call('POST', '/v1/queue/retry?limit=3')).statusCode).toBe(409);
  expect(queue.getFailed).toHaveBeenCalledExactlyOnceWith(0, 2);
  expect(good.retry).toHaveBeenCalledOnce();
  expect(uncertain.retry).toHaveBeenCalledOnce();
});

it('does not resubmit terminal batch jobs through either owner retry route', async () => {
  const batch = { ...job('batch-fixture'), data: { batchId: 'fixture' } };
  const ordinary = job('standalone-fixture');
  queue.getJob.mockResolvedValueOnce(batch).mockResolvedValueOnce(ordinary);
  const rejected = await call('POST', '/v1/queue/jobs/batch-fixture/retry');
  expect(rejected.statusCode).toBe(409);
  expect(rejected.json().code).toBe('BATCH_RETRY_REQUIRES_NEW_SUBMISSION');
  expect((await call('POST', '/v1/queue/jobs/standalone-fixture/retry')).statusCode).toBe(200);
  queue.getFailed.mockResolvedValueOnce([batch, ordinary]);
  const result = await call('POST', '/v1/queue/retry?limit=2');
  expect(result.json()).toMatchObject({ retried: 1, skipped: 1, requires_new_submission: 1,
    jobs: [{ job_id: 'batch-fixture', outcome: 'requires_new_submission' }, { job_id: 'standalone-fixture', outcome: 'applied' }],
  });
  expect(batch.retry).not.toHaveBeenCalled();
  expect(ordinary.retry).toHaveBeenCalledTimes(2);
});

it('gives a concurrent retry the in-progress receipt but never starts the job twice', async () => {
  const gotToRetry = Promise.withResolvers();
  const releaseRetry = Promise.withResolvers();
  const selected = job('hold');
  selected.retry.mockImplementation(() => { gotToRetry.resolve(); return releaseRetry.promise; });
  queue.getFailed.mockResolvedValueOnce([selected]);
  const first = call('POST', '/v1/queue/retry?limit=2');
  await gotToRetry.promise;
  const concurrent = await call('POST', '/v1/queue/retry?limit=2');
  expect(concurrent.statusCode).toBe(202);
  expect(concurrent.json()).toMatchObject({ state: 'running', jobs: [{ job_id: 'hold', outcome: 'unconfirmed' }] });
  releaseRetry.resolve();
  expect((await first).json()).toMatchObject({ state: 'complete', retried: 1 });
  expect(selected.retry).toHaveBeenCalledOnce();
});

it('limits an owner drain to the selected page and skips jobs whose state changed', async () => {
  const [done, moved, later] = [job('a', 'completed'), job('b', 'waiting'), job('c', 'completed')];
  queue.getCompleted.mockResolvedValueOnce([done, moved, later]);
  const result = await call('DELETE', '/v1/queue/completed?limit=2');
  expect(result.statusCode).toBe(200);
  expect(result.json()).toMatchObject({
    drained: 1, skipped: 1, has_more: true,
    jobs: [{ job_id: 'a', outcome: 'applied' }, { job_id: 'b', outcome: 'state_changed' }],
  });
  expect(moved.remove).not.toHaveBeenCalled();
  expect(later.remove).not.toHaveBeenCalled();
});
