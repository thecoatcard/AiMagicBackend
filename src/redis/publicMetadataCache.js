const CACHE_VERSION=1;
const DEFAULT_MAX_BYTES=128*1024;
// Atomic monotonic observation update; slow/stale writers cannot overwrite a
// newer cached snapshot. A Redis failure never controls provider access.
const PUT_NEWER = `
local current=redis.call('GET',KEYS[1])
if current then
  local ok, parsed=pcall(cjson.decode,current)
  if ok and type(parsed)=='table' and parsed.v==1 and type(parsed.observedAt)=='number' and parsed.observedAt<=tonumber(ARGV[4]) then
    if parsed.observedAt>tonumber(ARGV[1]) then return 0 end
    if parsed.observedAt==tonumber(ARGV[1]) and (parsed.revoked==true or ARGV[5]~='1') then return 0 end
  end
end
redis.call('SET',KEYS[1],ARGV[2],'PX',ARGV[3])
return 1
`;

export function createPublicMetadataCache({redis,namespace,now=Date.now,hardTtlMs=60*60_000,timeoutMs=125,maxBytes=DEFAULT_MAX_BYTES}={}){
  const keyFor=key=>namespace+':'+key;
  // Only an optional acceleration layer. Do not queue cache operations on
  // disconnected Redis or let its retries stall a public metadata read.
  async function bounded(operation){
    let timer;
    try{
      const client=redis?.();
      if(!client||client.status!=='ready')return null;
      return await Promise.race([Promise.resolve().then(()=>operation(client)),new Promise(resolve=>{timer=setTimeout(()=>resolve(null),timeoutMs);})]);
    }catch{return null;}finally{clearTimeout(timer);}
  }
  function validTimestamp(observedAt){
    const age=now()-observedAt;
    return Number.isSafeInteger(observedAt)&&observedAt>=0&&age>=0&&age<hardTtlMs;
  }
  async function read(key,validate){
    const raw=await bounded(client=>client.get(keyFor(key)));
    if(typeof raw!=='string'||Buffer.byteLength(raw,'utf8')>maxBytes)return null;
    try{
      const entry=JSON.parse(raw);
      if(entry?.v!==CACHE_VERSION||!validTimestamp(entry.observedAt))return null;
      if(entry.revoked===true&&entry.data===null)return {observedAt:entry.observedAt,revoked:true};
      if(!validate(entry.data))return null;
      return {observedAt:entry.observedAt,data:entry.data};
    }catch{return null;}
  }
  async function write(key,entry){
    const observedAt=entry.observedAt;
    let raw;
    try{
      if(!validTimestamp(observedAt))return false;
      raw=JSON.stringify(entry);
    }catch{return false;}
    if(Buffer.byteLength(raw,'utf8')>maxBytes)return false;
    // Compute physical expiry from observation time; reads independently
    // check timestamp, so a delayed cache write cannot extend freshness.
    const ttl=Math.max(1,hardTtlMs-(now()-observedAt));
    const result=await bounded(client=>client.eval(PUT_NEWER,1,keyFor(key),String(observedAt),raw,String(ttl),String(now()),entry.revoked===true?'1':'0'));
    return result===1;
  }
  async function put(key,data,validate,observedAt=now()){
    try{if(!validate(data))return false;}catch{return false;}
    return write(key,{v:CACHE_VERSION,observedAt,data});
  }
  // A confirmed missing/private repository must fence delayed prior public
  // writes. No private details are retained, only an opaque denial timestamp.
  async function invalidate(key,observedAt=now()){
    return write(key,{v:CACHE_VERSION,observedAt,revoked:true,data:null});
  }
  return {read,put,invalidate};
}
