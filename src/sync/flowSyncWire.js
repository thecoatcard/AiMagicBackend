import {createHash,createPublicKey,verify} from 'node:crypto';
import {types} from 'node:util';
export const SYNC_LIMITS=Object.freeze({eventBytes:65536,batchCount:16,batchBytes:524288,pageBytes:262144,maxNotes:5000,maxNoteBytes:33554432,maxMembers:8,maxControls:256,maxTombstones:5000,maxRequests:120,maxSafetyRequests:32,requestTtlMs:60000,pairTtlMs:300000});
const DOMAINS=new Set(['note-op','record','head','genesis','membership','request','request-body','device-fingerprint','wrap','pair-proof','pair-approve','pair-secret','pair-secret-wrap','pair-proof-record']);
function plainArray(v,n){if(types.isProxy(v)||!Array.isArray(v)||Object.getPrototypeOf(v)!==Array.prototype||'toJSON' in Array.prototype||v.length!==n||Reflect.ownKeys(v).length!==n+1)return false;for(let i=0;i<n;i++){const d=Object.getOwnPropertyDescriptor(v,String(i));if(!d||!d.enumerable||!Object.hasOwn(d,'value'))return false;}return true;}
const array=plainArray;
export const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
export const installId=v=>typeof v==='string'&&/^[A-Za-z0-9._:-]{1,128}$/.test(v);
export const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
export const uint=v=>Number.isSafeInteger(v)&&v>=0&&!Object.is(v,-0);
const epoch=v=>uint(v)&&v>=1;
export function canonicalB64(v,min,max=min){if(typeof v!=='string'||v.length>Math.ceil(max*4/3)||!/^[A-Za-z0-9_-]*$/.test(v))return false;const b=Buffer.from(v,'base64url');return b.length>=min&&b.length<=max&&b.toString('base64url')===v;}
function validUnicode(s){for(let i=0;i<s.length;i++){const a=s.charCodeAt(i);if(a>=0xd800&&a<=0xdbff){const b=s.charCodeAt(++i);if(!(b>=0xdc00&&b<=0xdfff))return false;}else if(a>=0xdc00&&a<=0xdfff)return false;}return true;}
function tupleCopy(v,d=0){if(d>24)throw new TypeError('Invalid sync tuple');if(v===null||uint(v))return v;if(typeof v==='string'&&v.length<=SYNC_LIMITS.batchBytes&&validUnicode(v))return v;if(types.isProxy(v)||!Array.isArray(v)||v.length>SYNC_LIMITS.maxNotes||!plainArray(v,v.length))throw new TypeError('Invalid sync tuple');return Array.from({length:v.length},(_,i)=>tupleCopy(Object.getOwnPropertyDescriptor(v,String(i)).value,d+1));}
function tuple(v){try{tupleCopy(v);return true;}catch{return false;}}
export function wireBytes(domain,value){if(!DOMAINS.has(domain))throw new TypeError('Invalid sync domain');const copy=tupleCopy(value);const bytes=Buffer.from(`aimagic-sync/v1/${domain}\0${JSON.stringify(copy)}`,'utf8');if(bytes.length>SYNC_LIMITS.batchBytes+4096)throw new TypeError('Sync tuple too large');return bytes;}
export function wireHash(domain,value){return createHash('sha256').update(wireBytes(domain,value)).digest('hex');}
export const same=(a,b)=>{try{return JSON.stringify(tupleCopy(a))===JSON.stringify(tupleCopy(b));}catch{return false;}};
export function typedKey(v,type){if(!canonicalB64(v,44))return null;try{const raw=Buffer.from(v,'base64url'),key=createPublicKey({key:raw,type:'spki',format:'der'});return key.asymmetricKeyType===type&&key.export({type:'spki',format:'der'}).equals(raw)?key:null;}catch{return null;}}
export function verifyWireSignature(domain,value,sig,key){if(!canonicalB64(sig,64))return false;try{const k=typedKey(key,'ed25519');return Boolean(k&&verify(null,wireBytes(domain,value),k,Buffer.from(sig,'base64url')));}catch{return false;}}
function origin(v){if(typeof v!=='string'||v.length>256)return false;try{const u=new URL(v);return u.protocol==='https:'&&!u.username&&!u.password&&u.origin===v;}catch{return false;}}
export function validateScope(s){return array(s,5)&&origin(s[0])&&typeof s[1]==='string'&&/^[a-f0-9]{24}$/.test(s[1])&&s[2]==='flow'&&uuid(s[3])&&s[4]==='note';}
export function validateMember(m){return array(m,4)&&uuid(m[0])&&installId(m[1])&&Boolean(typedKey(m[2],'ed25519'))&&Boolean(typedKey(m[3],'x25519'));}
export function validateMembers(ms){return !types.isProxy(ms)&&Array.isArray(ms)&&ms.length<=SYNC_LIMITS.maxMembers&&plainArray(ms,ms.length)&&ms.every(validateMember)&&ms.every((m,i)=>i===0||ms[i-1][0]<m[0])&&new Set(ms.map(m=>m[1])).size===ms.length&&new Set(ms.map(m=>m[2])).size===ms.length&&new Set(ms.map(m=>m[3])).size===ms.length;}
export function deviceFingerprint(m){if(!validateMember(m))throw new TypeError('Invalid sync member');return wireHash('device-fingerprint',[m[0],m[2],m[3]]);}
export function validateWrap(w){return array(w,13)&&w[0]===1&&validateScope(w[1])&&w.slice(2,5).every(epoch)&&uuid(w[5])&&hex(w[6])&&uuid(w[7])&&Boolean(typedKey(w[8],'x25519'))&&canonicalB64(w[9],32)&&canonicalB64(w[10],12)&&canonicalB64(w[11],32)&&canonicalB64(w[12],16);}
const head=(seq,digest)=>uint(seq)&&hex(digest);
export function validateNote(e){if(!array(e,5))return false;const [h,n,c,t,sig]=e;return array(h,14)&&h[0]===1&&validateScope(h[1])&&installId(h[2])&&uuid(h[3])&&h.slice(4,7).every(epoch)&&uuid(h[7])&&uuid(h[8])&&['put','delete'].includes(h[9])&&uint(h[10])&&(h[10]===0?h[11]===null:hex(h[11]))&&head(h[12],h[13])&&canonicalB64(n,12)&&canonicalB64(c,1,SYNC_LIMITS.eventBytes)&&canonicalB64(t,16)&&canonicalB64(sig,64)&&Buffer.byteLength(JSON.stringify(e),'utf8')<=SYNC_LIMITS.eventBytes;}
export function validateControl(ce){if(!array(ce,2)||!canonicalB64(ce[1],64))return false;const c=ce[0];return array(c,19)&&c[0]===1&&validateScope(c[1])&&installId(c[2])&&uuid(c[3])&&c.slice(4,7).every(epoch)&&uuid(c[7])&&['enroll','revoke','withdraw'].includes(c[8])&&head(c[9],c[10])&&c.slice(11,14).every(epoch)&&uuid(c[14])&&(c[15]===null||uuid(c[15]))&&validateMembers(c[16])&&!types.isProxy(c[17])&&Array.isArray(c[17])&&plainArray(c[17],c[17].length)&&c[17].length<=SYNC_LIMITS.maxMembers&&c[17].every(validateWrap)&&(c[18]===null||hex(c[18]))&&Buffer.byteLength(JSON.stringify(ce),'utf8')<=SYNC_LIMITS.eventBytes;}
export function validatePair(p){return array(p,13)&&p[0]===1&&validateScope(p[1])&&uuid(p[2])&&validateMember(p[3])&&validateMember(p[4])&&p.slice(5,8).every(epoch)&&head(p[8],p[9])&&epoch(p[10])&&hex(p[11])&&validateWrap(p[12]);}
const PATHS=new Set(['/v1/sync-fixture/pair/start','/v1/sync-fixture/pair/prove','/v1/sync-fixture/pair/confirm','/v1/sync-fixture/pair/finish','/v1/sync-fixture/status','/v1/sync-fixture/push','/v1/sync-fixture/pull','/v1/sync-fixture/receipt','/v1/sync-fixture/control']);
export const SYNC_PATHS=Object.freeze([...PATHS]);
export function validateRequest(req){if(!array(req,3))return false;const[r,sig,body]=req;return array(r,12)&&r[0]===1&&r[1]==='POST'&&PATHS.has(r[2])&&validateScope(r[3])&&installId(r[4])&&uuid(r[5])&&r.slice(6,9).every(epoch)&&uuid(r[9])&&epoch(r[10])&&hex(r[11])&&canonicalB64(sig,64)&&Array.isArray(body)&&tuple(body)&&Buffer.byteLength(JSON.stringify(req),'utf8')<=SYNC_LIMITS.batchBytes+4096&&wireHash('request-body',body)===r[11];}
export function validGenesis(g){return array(g,6)&&g[0]===1&&validateScope(g[1])&&validateMember(g[2])&&g[3]===1&&g[4]===1&&g[5]===1;}
export const genesisDigest=g=>wireHash('genesis',g);
export const eventDigest=e=>wireHash('record',e);
export const nextHead=(prior,seq,event)=>wireHash('head',[prior,seq,eventDigest(event)]);
