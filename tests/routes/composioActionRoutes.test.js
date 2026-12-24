import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { composioActionRoutes } from '../../src/routes/composioActionRoutes.js';

describe('reviewed action routes default deny',()=>{
  it('returns typed unavailable before resolving or executing anything when independent capability is absent',async()=>{
    const app=Fastify();
    await app.register(composioActionRoutes);
    try {
      for(const [method,url] of [
        ['POST','/v2/composio/actions/prepare'],
        ['POST','/v2/composio/actions/00000000-0000-0000-0000-000000000000/execute'],
        ['GET','/v2/composio/actions/review/00000000-0000-0000-0000-000000000000'],
        ['POST','/v2/composio/actions/review/00000000-0000-0000-0000-000000000000/approve'],
      ]){
        const result=await app.inject({method,url});
        expect(result.statusCode).toBe(503);expect(result.json().code).toBe('ACTION_SECURITY_UNAVAILABLE');
        expect(result.headers['cache-control']).toBe('private, no-store');
      }
    }finally{await app.close();}
  });
});
