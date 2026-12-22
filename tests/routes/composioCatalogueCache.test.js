import { describe,it,expect,vi } from 'vitest';
import { createCatalogueCache } from '../../src/routes/composioCatalogueCache.js';
const pause=()=>new Promise(resolve=>setImmediate(resolve));
describe('bounded per-owner catalogue cache',()=>{
 it('coalesces concurrent hits, uses strict owner/view keys, expires and evicts LRU',async()=>{
  let clock=0;const cache=createCatalogueCache({secret:'synthetic-only',now:()=>clock,ttlMs:10,maxEntries:2,maxBytes:1000});
  const loader=vi.fn(async()=>({schema:'fixture'}));
  const call=(owner,key)=>cache.read({owner,key,loader});
  await Promise.all(Array.from({length:10},()=>call('a','x')));expect(loader).toHaveBeenCalledTimes(1);
  await call('b','x');await call('a','x');expect(loader).toHaveBeenCalledTimes(2);
  await call('a','y');await call('b','x');expect(loader).toHaveBeenCalledTimes(4);
  clock=11;await call('a','y');expect(loader).toHaveBeenCalledTimes(5);
 });
 it('one aborted waiter cannot cancel another; last waiter aborts provider and next request retries',async()=>{
   const cache=createCatalogueCache({secret:'synthetic-only'});
   let release,providerSignal;
   const loader=vi.fn(signal=>new Promise((resolve,reject)=>{providerSignal=signal;release=resolve;signal.addEventListener('abort',()=>reject(signal.reason),{once:true});}));
   const a=new AbortController(),b=new AbortController();
   const read=signal=>cache.read({owner:'a',key:'same',signal,loader});
   const first=read(a.signal),second=read(b.signal);await pause();
   a.abort();await expect(first).rejects.toBeDefined();expect(providerSignal.aborted).toBe(false);
   release({status:'ok'});expect(await second).toEqual({status:'ok'});
   const c=new AbortController(),d=new AbortController();
   const x=cache.read({owner:'a',key:'different',signal:c.signal,loader}),y=cache.read({owner:'a',key:'different',signal:d.signal,loader});
   await pause();c.abort();d.abort();await Promise.allSettled([x,y]);expect(providerSignal.aborted).toBe(true);
   expect(await cache.read({owner:'a',key:'different',loader:async()=>({status:'retried'})})).toEqual({status:'retried'});
 });
 it('caps distinct pending lookups while permitting same-owner coalescing',async()=>{
   const cache=createCatalogueCache({secret:'synthetic-only',maxInflight:1});
   let release;const loader=vi.fn(()=>new Promise(resolve=>{release=resolve;}));
   const first=cache.read({owner:'a',key:'one',loader}),second=cache.read({owner:'a',key:'one',loader});
   await pause();await expect(cache.read({owner:'b',key:'two',loader})).rejects.toThrow('capacity');
   release({ok:true});await Promise.all([first,second]);expect(loader).toHaveBeenCalledOnce();
 });
 it('does not cache errors/partial misses, and invalidation fences pending completion',async()=>{
  const cache=createCatalogueCache({secret:'synthetic-only'});
  const bad=vi.fn(async()=>{throw Error('unavailable')});
  for(let i=0;i<2;i++)await expect(cache.read({owner:'a',key:'error',loader:bad})).rejects.toThrow('unavailable');
  expect(bad).toHaveBeenCalledTimes(2);
  const partial=vi.fn(async()=>({ok:false}));
  for(let i=0;i<2;i++)await cache.read({owner:'a',key:'partial',loader:partial,cacheWhen:r=>r.ok});
  expect(partial).toHaveBeenCalledTimes(2);
  let release;const old=cache.read({owner:'a',key:'switch',loader:()=>new Promise(resolve=>{release=resolve;})});await pause();
  cache.resetOwner('a');const fresh=await cache.read({owner:'a',key:'switch',loader:async()=>({current:true})});release({old:true});await expect(old).rejects.toThrow('Catalogue changed');
  expect(await cache.read({owner:'a',key:'switch',loader:async()=>({wrong:true})})).toEqual(fresh);
 });
});
