import { afterEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getDb: vi.fn() }));
vi.mock('../../src/db/client.js', () => mocks);
import { logRequest } from '../../src/db/logger.js';

afterEach(() => vi.useRealTimers());

it('pins a completed request to its observed UTC day even if database access is delayed', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-16T23:59:59.980Z'));
  let connect;
  mocks.getDb.mockImplementationOnce(() => new Promise(resolve => { connect = resolve; }));
  const insertOne = vi.fn().mockResolvedValue({ acknowledged: true });
  logRequest({ request_id: 'fixture-request', status: 'success' });
  vi.setSystemTime(new Date('2026-12-17T00:00:03Z'));
  connect({ collection: () => ({ insertOne }) });
  await Promise.resolve();
  expect(insertOne).toHaveBeenCalledExactlyOnceWith({
    request_id: 'fixture-request', status: 'success', created_at: new Date('2026-12-16T23:59:59.980Z'),
  });
});