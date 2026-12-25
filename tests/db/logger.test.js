import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockDb } = vi.hoisted(() => {
  const cols = {};
  const mkCol = () => ({ insertOne: vi.fn().mockResolvedValue({}) });
  return { mockDb: { collection: vi.fn((n) => { if (!cols[n]) cols[n] = mkCol(); return cols[n]; }) } };
});
vi.mock('../../src/db/client.js', () => ({
  getDb: vi.fn().mockResolvedValue(mockDb),
}));

import { logRequest, logError } from '../../src/db/logger.js';

describe('logRequest()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should not throw (fire-and-forget)', () => {
    expect(() => logRequest({
      request_id: 'req1',
      model: 'model-a',
      api_key_masked: 'AIza…****',
      latency_ms: 100,
      status: 'success',
      retries: 0,
      prompt_length: 10,
    })).not.toThrow();
  });
});

it('writes attributed legacy terminal requests only into the legacy portfolio source', async () => {
  mockDb.collection.mockClear();
  logRequest({ request_id: 'portfolio-legacy-fixture', user_email: 'fixture@example.test', status: 'success' });
  await vi.waitFor(() => expect(mockDb.collection).toHaveBeenCalledExactlyOnceWith('requests'));
});

describe('logError()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should not throw (fire-and-forget)', () => {
    expect(() => logError({
      type: '429',
      model: 'model-a',
      key_masked: 'AIza…****',
    })).not.toThrow();
  });
});
it('persists only necessary legacy accounting attribution and bounded failure codes, never private debug payloads',async()=>{
 vi.clearAllMocks();
 const owner='fixture@example.invalid',canary='PRIVATE-DIAGNOSTIC-CANARY';
 logRequest({request_id:'fixture-request',model:'gemini-test',status:'success',user_email:owner,operation:'generation',latency_ms:10,prompt:canary,providerResponse:canary,usage_metadata:{totalTokenCount:10,raw:canary},model_routing:{requested_mode:'explicit',requested_model:'gemini-test',dispatches:1,raw:canary}});
 logError({type:'timeout',model:'gemini-test',request_id:'fixture-request',user_email:owner,message:canary,providerResponse:canary,key_masked:canary,usage_metadata:{totalTokenCount:9,raw:canary}});
 await vi.waitFor(()=>expect(mockDb.collection('errors').insertOne).toHaveBeenCalled());
 const request=mockDb.collection('requests').insertOne.mock.calls.at(-1)[0],error=mockDb.collection('errors').insertOne.mock.calls.at(-1)[0];
 expect(request.user_email).toBe(owner);expect(request.usage_metadata).toEqual({totalTokenCount:10});expect(request.model_routing.dispatches).toBe(1);
 expect(error.type).toBe('timeout');expect(error).not.toHaveProperty('user_email');
 expect(JSON.stringify({request,error})).not.toContain(canary);expect(JSON.stringify(error)).not.toContain(owner);
});
