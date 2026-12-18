import { beforeEach, describe, expect, it, vi } from 'vitest';

const rows = vi.hoisted(() => ({
  gateway_requests: [], gateway_usage_events: [],
}));
const readOptions = vi.hoisted(() => vi.fn());
const db = vi.hoisted(() => ({
  collection: name => ({
    findOne: async (filter, options) => {
      readOptions(name, options);
      const matches = rows[name].filter(row => Object.entries(filter).every(([key, value]) =>
        value && typeof value === 'object' && '$ne' in value ? row[key] !== value.$ne : row[key] === value));
      if (options?.sort?.occurred_at === -1) matches.sort((a, b) => b.occurred_at - a.occurred_at || b._id.localeCompare(a._id));
      return matches[0] ?? null;
    },
  }),
}));
vi.mock('../../src/db/client.js', () => ({ getDb: async () => db }));

import { getGatewayRequestStatus } from '../../src/db/gatewayRequestStatus.js';

const scope = { requestId: 'r1', accountEmail: 'User@Test.com', installationId: 'i1', product: 'web' };

describe('getGatewayRequestStatus()', () => {
  beforeEach(() => {
    readOptions.mockClear();
    rows.gateway_usage_events.length = 0;
    rows.gateway_requests.splice(0, rows.gateway_requests.length, {
      request_id: 'r1', account_email: 'user@test.com', installation_id: 'i1', product: 'web',
      operation: 'web_chat', state: 'DISPATCHING', payload_hash: 'secret', idempotency_key: 'k',
      created_at: 1, updated_at: 2,
    });
  });

  it('returns only safe fields and null usage when none is known', async () => {
    const status = await getGatewayRequestStatus(scope);
    expect(status).toMatchObject({ request_id: 'r1', state: 'DISPATCHING', usage: null });
    expect(JSON.stringify(status)).not.toContain('secret');
  });

  it('includes observed usage and never crosses installation or product', async () => {
    const attempt = (status, occurred_at, total_tokens, retry_planned = false) => ({
      _id: 'entry-' + occurred_at, request_id: 'r1', account_email: 'user@test.com', product: 'web',
      status, occurred_at, retry_planned, usage: { source: 'observed', total_tokens },
    });
    rows.gateway_usage_events.push(attempt('FAILED', 3, 900, true), attempt('SUCCEEDED', 1, 100),
      attempt('SUCCEEDED', 2, 3), attempt('SUCCEEDED', 4, 999, true));
    expect((await getGatewayRequestStatus(scope)).usage).toBeNull();
    rows.gateway_requests[0].state = 'SUCCEEDED';
    expect((await getGatewayRequestStatus(scope)).usage).toEqual({ source: 'observed', total_tokens: 3 });
    expect(readOptions).toHaveBeenCalledWith('gateway_requests', expect.objectContaining({ maxTimeMS: 3000 }));
    expect(readOptions).toHaveBeenCalledWith('gateway_usage_events', expect.objectContaining({ maxTimeMS: 3000 }));
    expect(await getGatewayRequestStatus({ ...scope, installationId: 'other' })).toBeNull();
    expect(await getGatewayRequestStatus({ ...scope, product: 'flow' })).toBeNull();
    expect(await getGatewayRequestStatus({ ...scope, accountEmail: 'other@test.com' })).toBeNull();
  });
});
