import {createHash,createPublicKey,verify} from 'node:crypto';
import {types} from 'node:util';
const DOMAIN='aimagic-release/v1/promotion\0',MAX=64*1024;
const hash=(bytes)=>createHash('sha256').update(bytes).digest('hex');
const hex=(v,n)=>typeof v==='string'&&v.length===n&&/^[a-f0-9]+$/.test(v);
const uint=v=>Number.isSafeInteger(v)&&v>=0&&!Object.is(v,-0);
const pos=v=>uint(v)&&v>0;
const token=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(v)&&!v.includes('..');
function arr(v,n){if(types.isProxy(v)||!Array.isArray(v)||Object.getPrototypeOf(v)!==Array.prototype||'toJSON' in Array.prototype||v.length!==n||Reflect.ownKeys(v).length!==n+1)return false;for(let i=0;i<n;i++){const d=Object.getOwnPropertyDescriptor(v,String(i));if(!d?.enumerable||!Object.hasOwn(d,'value'))return false;}return true;}
function clone(v,depth=0){if(depth>12)throw Error('Invalid release tuple');if(v===null||uint(v))return v;if(typeof v==='string'&&v.length<=MAX&&Buffer.from(v).toString('utf8')===v)return v;if(types.isProxy(v)||!Array.isArray(v)||v.length>1000||!arr(v,v.length))throw Error('Invalid release tuple');return Array.from({length:v.length},(_,i)=>clone(Object.getOwnPropertyDescriptor(v,String(i)).value,depth+1));}
const same=(a,b)=>{try{return JSON.stringify(clone(a))===JSON.stringify(clone(b));}catch{return false;}};
const exactObject=(v,keys)=>{if(!v||types.isProxy(v)||Object.getPrototypeOf(v)!==Object.prototype||Reflect.ownKeys(v).length!==keys.length)return false;return keys.every(k=>{const d=Object.getOwnPropertyDescriptor(v,k);return d?.enumerable&&Object.hasOwn(d,'value');});};
const validVersion=v=>typeof v==='string'&&v.length<=32&&/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(v)&&v.split('.').every(x=>uint(Number(x)));
const fileName=v=>typeof v==='string'&&v.length<=180&&/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v)&&!v.includes('..')&&!v.endsWith('.');
function validEndpoint(v,local){if(typeof v!=='string'||v.length>200)return false;try{const u=new URL(v);if(u.origin!==v||u.username||u.password)return false;if(local)return ['http:','https:'].includes(u.protocol)&&['127.0.0.1','[::1]'].includes(u.hostname)&&Boolean(u.port);return u.protocol==='https:'&&!['127.0.0.1','[::1]','localhost'].includes(u.hostname);}catch{return false;}}
function validSigning(v,local){if(!arr(v,4))return false;if(local)return v[0]==='unsigned-test-only'&&v.slice(1).every(x=>x===null);return v[0]==='verified'&&typeof v[1]==='string'&&v[1].length>0&&v[1].length<=160&&hex(v[2],64)&&typeof v[3]==='string'&&Number.isFinite(Date.parse(v[3]))&&new Date(v[3]).toISOString()===v[3];}
function validManifestCopy(m){if(!arr(m,30))return false;const local=m[4]==='qa-local'&&m[5]==='fixture-local',prod=m[4]==='production'&&m[5]==='production';if(!local&&!prod)return false;
 if(m[0]!==1||!pos(m[1])||!uint(m[2])||m[1]<=m[2]||!validVersion(m[3])||!token(m[6])||m[7]!=='flow'||!token(m[8])||!token(m[9])||!validEndpoint(m[10],local)||!hex(m[11],40)||!hex(m[12],40)||!m.slice(13,21).every(x=>hex(x,64))||typeof m[21]!=='string'||!m[21].startsWith('sha256:')||!hex(m[21].slice(7),64)||!hex(m[22],64)||!hex(m[23],64))return false;
 const files=m[24];if(!arr(files,3)||!files.every((f,i)=>arr(f,5)&&f[0]===['installer','blockmap','feed'][i]&&fileName(f[1])&&pos(f[2])&&hex(f[3],64)&&hex(f[4],128))||!files[0][1].endsWith('.exe')||files[1][1]!==`${files[0][1]}.blockmap`||files[2][1]!=='latest.yml'||new Set(files.map(f=>f[1].toLowerCase())).size!==3)return false;
 return validSigning(m[25],local)&&pos(m[26])&&m[26]<=1000&&(m[27]===null||pos(m[27])&&m[27]<m[1])&&uint(m[28])&&pos(m[29])&&m[28]<m[29]&&m[29]-m[28]<=86400000&&Buffer.byteLength(JSON.stringify(m))<=MAX;
}
export function validateReleaseManifest(value){try{return validManifestCopy(clone(value));}catch{return false;}}
export function releaseBytes(value){const m=clone(value);if(!validManifestCopy(m))throw Error('Invalid release manifest');return Buffer.from(DOMAIN+JSON.stringify(m),'utf8');}
function decode(v,n){if(typeof v!=='string'||!/^[A-Za-z0-9_-]+$/.test(v)||v.length>Math.ceil(n*4/3))return null;const b=Buffer.from(v,'base64url');return b.length===n&&b.toString('base64url')===v?b:null;}
function pin(v){const bytes=decode(v,44);if(!bytes)return null;try{const key=createPublicKey({key:bytes,format:'der',type:'spki'});return key.asymmetricKeyType==='ed25519'&&key.export({type:'spki',format:'der'}).equals(bytes)?{key,id:hash(bytes)}:null;}catch{return null;}}
export const unverifiedReleaseIdentity=Object.freeze({status:'unverified'});
const registeredReaders=new WeakSet();
// Deny-only runtime guard: environment cannot select keys or authorize trust.
const localRuntime=()=>['test','development'].includes(process.env.NODE_ENV);
const policyKeys=['kind','publicKey','floor','expectedManifest','rollbackTarget'];
const producerKeys=['kind','backendCommit','backendLockSha256','toolchainSha256','backendImageDigest','backendProtocolSha256','backendPolicySha256','sourceClean'];
function validProducer(p,m){return exactObject(p,producerKeys)&&p.kind==='local-fixture'&&p.sourceClean===true&&p.backendCommit===m[12]&&p.backendLockSha256===m[14]&&p.toolchainSha256===m[20]&&p.backendImageDigest===m[21]&&p.backendProtocolSha256===m[22]&&p.backendPolicySha256===m[23];}
function validRollback(m,target){if(m[27]===null)return target===null;return arr(target,7)&&target[0]===m[27]&&target[1]===m[12]&&target[2]===m[14]&&target[3]===m[20]&&target[4]===m[21]&&target[5]===m[22]&&target[6]===m[23];}
// Deliberately local-fixture-only. No server environment/config/body can inject
// a trust pin, producer attestation, floor or clock. No release activation.
export function createLocalReleaseIdentity({envelope,trustedPolicy,producerEvidence,now}={}){
 let snapshot=null;
 try{const e=clone(envelope);if(!arr(e,3)||!validManifestCopy(e[0])||!exactObject(trustedPolicy,policyKeys)||trustedPolicy.kind!=='local-fixture'||typeof now!=='function')throw Error('Unavailable');const m=e[0],k=pin(trustedPolicy.publicKey),sig=decode(e[2],64);
  if(!localRuntime()||m[4]!=='qa-local'||m[5]!=='fixture-local'||!k||e[1]!==k.id||!sig||!verify(null,releaseBytes(m),k.key,sig)||!uint(trustedPolicy.floor)||m[2]!==trustedPolicy.floor||m[1]<=trustedPolicy.floor||!same(m,trustedPolicy.expectedManifest)||!validRollback(m,trustedPolicy.rollbackTarget)||!validProducer(producerEvidence,m))throw Error('Unavailable');
  snapshot={issued:m[28],expires:m[29],projection:Object.freeze({status:'verified',backend_commit:m[12],protocol_sha256:m[22],policy_sha256:m[23],image_digest:m[21],epoch:m[1],channel:m[4],environment:m[5]})};
 }catch{/* Default unverified: malformed/missing/unsigned data is never authority. */}
 const reader=()=>{try{const t=now?.();return localRuntime()&&snapshot&&uint(t)&&snapshot.issued<=t&&t<snapshot.expires?snapshot.projection:unverifiedReleaseIdentity;}catch{return unverifiedReleaseIdentity;}};registeredReaders.add(reader);return Object.freeze(reader);
}
export function projectReleaseIdentity(reader,request){try{if(!registeredReaders.has(reader)||!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(request?.raw?.socket?.remoteAddress))return unverifiedReleaseIdentity;return reader();}catch{return unverifiedReleaseIdentity;}}
