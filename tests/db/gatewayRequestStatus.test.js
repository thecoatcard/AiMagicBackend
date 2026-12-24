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
it('bound recovery store reads exact account, installation, public key and input digest without exposing old records',async()=>{
 const {getBoundGatewayRecoveryStatus}=await import('../../src/db/gatewayRecoveryStatus.js');
 const accountId='a'.repeat(24),idempotencyKey='7eb7fae2-ad22-4106-831a-8a4945814aa2',requestId='8eb7fae2-ad22-4106-831a-8a4945814aa2',payloadDigest='c'.repeat(64);
 const proof={version:1,kind:'text',digest:'b'.repeat(64),event_count:2,byte_count:7};
 const identity={accountId,accountEmail:'user@test.com',installationId:'i1',product:'flow',idempotencyKey,payloadDigest,requestId};
 rows.gateway_requests.splice(0,rows.gateway_requests.length,{request_id:requestId,account_email:'user@test.com',recovery_account_id:accountId,recovery_version:1,installation_id:'i1',product:'flow',operation:'flow_chat',idempotency_key:idempotencyKey,payload_hash:payloadDigest,state:'SUCCEEDED',created_at:1,updated_at:2,recovery_output_proof:proof});
 rows.gateway_usage_events.splice(0,rows.gateway_usage_events.length,{request_id:requestId,account_email:'user@test.com',product:'flow',status:'SUCCEEDED',usage:{total_tokens:7},occurred_at:2,_id:'r'});
 const status=await getBoundGatewayRecoveryStatus(identity);expect(status.output_proof).toEqual(proof);expect(status.usage).toEqual({total_tokens:7});expect(status).not.toHaveProperty('payload_hash');expect(status).not.toHaveProperty('idempotency_key');
 expect(await getBoundGatewayRecoveryStatus({...identity,accountId:'d'.repeat(24)})).toBeNull();
 expect(await getBoundGatewayRecoveryStatus({...identity,installationId:'i2'})).toBeNull();expect(await getBoundGatewayRecoveryStatus({...identity,payloadDigest:'d'.repeat(64)})).toBeNull();
 expect(await getGatewayRequestStatus({requestId,accountEmail:'user@test.com',installationId:'i1',product:'flow'})).toBeNull();
 rows.gateway_requests[0].state='CANCELLED';delete rows.gateway_requests[0].recovery_output_proof;
 expect((await getBoundGatewayRecoveryStatus(identity)).dispatch_status).toBe('not_dispatched');
 rows.gateway_requests[0].dispatch_claimed_at=new Date();expect((await getBoundGatewayRecoveryStatus(identity)).dispatch_status).toBe('unconfirmed');
 delete rows.gateway_requests[0].recovery_account_id;expect(await getBoundGatewayRecoveryStatus(identity)).toBeNull();
});
