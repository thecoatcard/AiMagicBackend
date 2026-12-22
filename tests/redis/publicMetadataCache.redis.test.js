import { describe,it,expect } from 'vitest';
import Redis from 'ioredis';
import { randomUUID } from 'node:crypto';
import { createPublicMetadataCache } from '../../src/redis/publicMetadataCache.js';
const fixture=process.env.PUBLIC_METADATA_TEST_REDIS_URL;
if(fixture){
  const u=new URL(fixture);
  if(u.protocol!=='redis:'||!['127.0.0.1','localhost'].includes(u.hostname)||u.username||u.password||!u.port)throw new Error('Use a disposable Redis fixture on loopback with a dedicated port');
}
describe.skipIf(!fixture)('public metadata cache on disposable Redis',()=>{
  it('persists one bounded snapshot across readers, rejects stale writes and expires physical TTL',async()=>{
    const client=new Redis(fixture,{maxRetriesPerRequest:0,enableOfflineQueue:false,lazyConnect:true});
    await client.connect();
    const namespace='aimagic:fixture:public-catalog:'+randomUUID(),key='repo',rawKey=namespace+':'+key;
    let now=Date.now();
    const options={redis:()=>client,namespace,now:()=>now,hardTtlMs:1000,timeoutMs:200};
    const a=createPublicMetadataCache(options),b=createPublicMetadataCache(options),valid=d=>d?.public===true&&typeof d.value==='string';
    try{
      const first={public:true,value:'v1'},second={public:true,value:'v2'};
      expect(await a.put(key,first,valid,now)).toBe(true);
      expect(await b.read(key,valid)).toEqual({data:first,observedAt:now});
      const age=await client.pttl(rawKey);expect(age).toBeGreaterThan(0);expect(age).toBeLessThanOrEqual(1000);
      now+=10;expect(await b.put(key,second,valid,now)).toBe(true);
      expect(await a.put(key,first,valid,now-5)).toBe(false);
      expect((await a.read(key,valid)).data).toEqual(second);
      expect(await a.put(key,{public:false,value:'PRIVATE-FIXTURE'},valid,now)).toBe(false);
      expect(await client.get(rawKey)).not.toContain('PRIVATE-FIXTURE');
      // Simulate a corrupted future cache row; a fresh validated snapshot
      // must be able to replace it and its TTL must stay bounded.
      await client.set(rawKey,JSON.stringify({v:1,observedAt:now+50_000,data:first}),'PX',1000);
      expect(await a.read(key,valid)).toBeNull();
      expect(await b.put(key,second,valid,now)).toBe(true);
      expect(await a.invalidate(key,now)).toBe(true); // revocation wins equal timestamp
      expect(await b.read(key,valid)).toEqual({observedAt:now,revoked:true});
      expect(await b.put(key,first,valid,now-1)).toBe(false);
      expect(await b.put(key,first,valid,now)).toBe(false);
      now+=1001;expect(await a.read(key,valid)).toBeNull();
      await new Promise(resolve=>setTimeout(resolve,1100));
      expect(await client.get(rawKey)).toBeNull();
    }finally{await client.del(rawKey).catch(()=>{});client.disconnect();}
  });
});
