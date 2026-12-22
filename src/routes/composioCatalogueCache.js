import { createHmac } from 'node:crypto';

// Short-lived process-local catalogue cache. Its callers supply a stable
// authenticated owner, never a client account ID; the HMAC key prevents private
// search words from being retained in keys. No app data or execution results.
export function createCatalogueCache({
  secret, now = Date.now, ttlMs = 15_000, maxEntries = 128, maxBytes = 2 * 1024 * 1024, maxInflight = 64,
} = {}) {
  const cached = new Map(), pending = new Map();
  let bytes = 0;
  function keyFor(owner, key) {
    return createHmac('sha256', secret).update(JSON.stringify(['composio-catalogue-cache:v1',owner,key])).digest('hex');
  }
  function remove(key) {
    const old = cached.get(key);
    if (old) { bytes -= old.bytes; cached.delete(key); }
  }
  function resetOwner(owner) {
    for (const [key, item] of cached) if (item.owner === owner) remove(key);
    // Fence both cache writes and responses. A connection change invalidates
    // the earlier catalogue view even if the provider ignored cancellation.
    for (const [key, item] of pending) if (item.owner === owner) {
      item.invalidated=true;pending.delete(key);item.controller.abort();
    }
  }
  function store(key, owner, value) {
    let json;
    try { json = JSON.stringify(value); } catch { return; }
    if (typeof json !== 'string') return;
    const size = Buffer.byteLength(json);
    if (size > maxBytes) return;
    remove(key);
    while (cached.size && (cached.size >= maxEntries || bytes + size > maxBytes)) remove(cached.keys().next().value);
    if (maxEntries <= 0 || bytes + size > maxBytes) return;
    cached.set(key, { owner, json, bytes:size, expiresAt:now()+ttlMs });
    bytes += size;
  }
  function subscribe(entry, signal, key) {
    entry.waiters++;
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (handler, value) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        entry.waiters--;
        if (entry.waiters===0&&!entry.settled){
          if (pending.get(key)===entry) pending.delete(key);
          entry.controller.abort();
        }
        handler(value);
      };
      const onAbort=()=>done(reject,signal.reason??new Error('Catalogue request cancelled'));
      if(signal?.aborted){onAbort();return;}
      signal?.addEventListener('abort',onAbort,{once:true});
      entry.promise.then(v=>done(resolve,v),e=>done(reject,e));
    });
  }
  function read({owner,key,signal,loader,useCache=true,cacheWhen=()=>true}) {
    if(signal?.aborted)return Promise.reject(signal.reason??new Error('Catalogue request cancelled'));
    const id=keyFor(owner,key);
    if(useCache){
      const item=cached.get(id);
      if(item&&item.expiresAt>now()){
        cached.delete(id);cached.set(id,item); // LRU
        return Promise.resolve(JSON.parse(item.json));
      }
      if(item)remove(id);
    }
    let entry=pending.get(id);
    if(entry)return subscribe(entry,signal,id);
    // Bound distinct in-flight lookups too, so invalidation always fences
    // every active catalogue response and overload cannot fan out upstream.
    if(pending.size>=maxInflight)return Promise.reject(new Error('Catalogue request capacity reached'));
    const controller=new AbortController();
    entry={owner,controller,waiters:0,settled:false,promise:null};
    entry.promise=Promise.resolve().then(()=>loader(controller.signal)).then(value=>{
      if(entry.invalidated)throw new Error('Catalogue changed; retry the lookup');
      if(useCache&&pending.get(id)===entry&&!controller.signal.aborted&&cacheWhen(value))store(id,owner,value);
      return value;
    }).finally(()=>{
      entry.settled=true;
      if(pending.get(id)===entry)pending.delete(id);
    });
    // All waiters can disconnect before the shared lookup finishes. This
    // handler prevents an unattended rejection from becoming unhandled.
    entry.promise.catch(()=>{});
    pending.set(id,entry);
    return subscribe(entry,signal,id);
  }
  return {read,resetOwner};
}
