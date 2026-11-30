import { describe, expect, it, vi } from 'vitest';

const rows = vi.hoisted(() => ({
  gateway_requests: [], gateway_usage_events: [],
}));
const db = vi.hoisted(() => ({
  collection: name => ({
    findOne: async filter => rows[name].find(row =>
      Object.entries(filter).every(([key, value]) => row[key] === value)) ?? null,
  }),
}));
vi.mock('../../src/db/client.js', () => ({ getDb: async () => db }));

import { getGatewayRequestStatus } from '../../src/db/gatewayRequestStatus.js';

const scope = { requestId: 'r1', accountEmail: 'User@Test.com', installationId: 'i1', product: 'web' };

describe('getGatewayRequestStatus()', () => {
  it('returns only safe fields and null usage when none is known', async () => {
    rows.gateway_requests.push({
      request_id: 'r1', account_email: 'user@test.com', installation_id: 'i1', product: 'web',
      operation: 'web_chat', state: 'DISPATCHING', payload_hash: 'secret', idempotency_key: 'k',
      created_at: 1, updated_at: 2,
    });
    const status = await getGatewayRequestStatus(scope);
    expect(status).toMatchObject({ request_id: 'r1', state: 'DISPATCHING', usage: null });
    expect(JSON.stringify(status)).not.toContain('secret');
  });

  it('includes observed usage and never crosses installation or product', async () => {
    rows.gateway_usage_events.push({
      request_id: 'r1', account_email: 'user@test.com', product: 'web', usage: { source: 'observed', total_tokens: 3 },
    });
    expect((await getGatewayRequestStatus(scope)).usage).toEqual({ source: 'observed', total_tokens: 3 });
    expect(await getGatewayRequestStatus({ ...scope, installationId: 'other' })).toBeNull();
    expect(await getGatewayRequestStatus({ ...scope, product: 'flow' })).toBeNull();
    expect(await getGatewayRequestStatus({ ...scope, accountEmail: 'other@test.com' })).toBeNull();
  });
});
