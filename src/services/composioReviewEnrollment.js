import { createHash,createPublicKey,timingSafeEqual,verify } from 'node:crypto';

const reject=()=>Object.assign(new Error('ACTION_REVIEW_PROOF_INVALID'),{code:'ACTION_REVIEW_PROOF_INVALID'});
const exact=(obj,keys)=>obj&&typeof obj==='object'&&!Array.isArray(obj)&&Object.keys(obj).length===keys.length&&keys.every(k=>Object.hasOwn(obj,k));
const equal=(a,b)=>a.length===b.length&&timingSafeEqual(a,b);
const utf8=new TextDecoder('utf-8',{fatal:true});
const account=v=>typeof v==='string'&&/^[a-f0-9]{24}$/.test(v);
const opaque=(v,max=200)=>typeof v==='string'&&v.length>0&&v.length<=max&&/^[A-Za-z0-9_.:@/-]+$/.test(v);
const sha=x=>createHash('sha256').update(x).digest();
function decode(v,max){if(typeof v!=='string'||!v||!/^[A-Za-z0-9_-]+$/.test(v)||v.length>Math.ceil(max*4/3))throw reject();const bytes=Buffer.from(v,'base64url');if(bytes.length>max||bytes.toString('base64url')!==v)throw reject();return bytes;}
function exactHttpsOrigin(value){try{const u=new URL(value);return u.protocol==='https:'&&u.origin===value&&!u.username&&!u.password&&u.hostname&&!u.hostname.endsWith('.')?u:null;}catch{return null;}}
const authorityBrands=new WeakSet();
export const isIndependentReviewAuthority=value=>authorityBrands.has(value);

// This verifier authenticates the independently provisioned authority's signed
// assertion, not a native token or an arbitrary callback returning true. The
// authority itself must be separately operated and independently audited.
// One-use consumption is enforced by the stage flow transaction, not by JWT.
export function createIndependentReviewAuthority({issuer,audience,publicKeyPem}){
 const url=exactHttpsOrigin(issuer);if(!url||!opaque(audience))throw reject();
 const key=createPublicKey(publicKeyPem);if(key.asymmetricKeyType!=='ec'||key.asymmetricKeyDetails?.namedCurve!=='prime256v1')throw reject();
 const publicKeyFingerprint=sha(key.export({type:'spki',format:'der'})).toString('hex');
 const authority=Object.freeze({issuer,audience,publicKeyFingerprint,consumeBootstrap({proof,nonce,purpose,origin,stageId,now=Date.now()}){
  try{
   if(!exactHttpsOrigin(origin)||origin===issuer||!['enroll','recover'].includes(purpose)||!opaque(stageId)||!Number.isSafeInteger(now)||decode(nonce,32).length!==32||typeof proof!=='string'||proof.length>12000)throw reject();
   const parts=proof.split('.');if(parts.length!==3)throw reject();
   const headerText=utf8.decode(decode(parts[0],256)),header=JSON.parse(headerText);if(JSON.stringify(header)!==headerText||!exact(header,['alg','typ'])||header.alg!=='ES256'||header.typ!=='aimagic-review-bootstrap+jwt')throw reject();
   const bodyText=utf8.decode(decode(parts[1],4096)),body=JSON.parse(bodyText);if(JSON.stringify(body)!==bodyText)throw reject();const signature=decode(parts[2],64);if(signature.length!==64||!verify('sha256',Buffer.from(parts[0]+'.'+parts[1]),{key,dsaEncoding:'ieee-p1363'},signature))throw reject();
   if(!exact(body,['iss','aud','sub','accountId','purpose','nonce','origin','stageId','iat','exp','jti','assurance'])||body.iss!==issuer||body.aud!==audience||!opaque(body.sub,200)||!account(body.accountId)||body.purpose!==purpose||body.nonce!==nonce||body.origin!==origin||body.stageId!==stageId||body.assurance!=='independent-human-verified-v1'||!Number.isSafeInteger(body.iat)||!Number.isSafeInteger(body.exp)||body.exp<=body.iat||body.exp-body.iat>300||body.iat*1000>now+5000||body.exp*1000<=now||decode(body.jti,64).length<24)throw reject();
   return Object.freeze({verified:true,issuer,subject:body.sub,accountId:body.accountId,purpose,nonce,expiresAt:body.exp*1000,proofId:body.jti});
  }catch{throw reject();}
 }});authorityBrands.add(authority);return authority;
}

// Deliberately narrow definite-length CBOR subset for a none attestation object
// and ES256 COSE_Key. No tags, arrays, indefinite lengths, floats, ambiguous
// duplicate keys, or unbounded nesting. Reject unsupported authenticators.
function cbor(bytes,start=0){let pos=start,nodes=0;
 const read=(depth=0)=>{
  if(++nodes>64||depth>4||pos>=bytes.length)throw reject();
  const h=bytes[pos++],major=h>>>5,info=h&31;let n=info;
  if(info===24){if(pos>=bytes.length)throw reject();n=bytes[pos++];if(n<24)throw reject();}
  else if(info===25){if(pos+2>bytes.length)throw reject();n=bytes.readUInt16BE(pos);pos+=2;if(n<256)throw reject();}
  else if(info>=26)throw reject();
  if(major===0)return n;if(major===1)return -1-n;
  if(major===2||major===3){if(n>4096||pos+n>bytes.length)throw reject();const data=bytes.subarray(pos,pos+n);pos+=n;return major===2?data:utf8.decode(data);}
  if(major===5){if(n>12)throw reject();const out=new Map();for(let i=0;i<n;i++){const k=read(depth+1);if(typeof k!=='string'&&typeof k!=='number'||out.has(k))throw reject();out.set(k,read(depth+1));}return out;}
  throw reject();
 };
 return {value:read(),end:pos};
}
const exactMap=(obj,keys)=>obj instanceof Map&&obj.size===keys.length&&keys.every(k=>obj.has(k));
export function verifyReviewRegistration({credential,challenge,origin,rpId,userHandle,accountId}){
 try{
  const url=exactHttpsOrigin(origin);if(!url||url.hostname!==rpId||!account(accountId)||decode(challenge,32).length!==32||decode(userHandle,32).length!==32||!exact(credential,['id','rawId','type','response'])||credential.id!==credential.rawId||credential.type!=='public-key'||!exact(credential.response,['clientDataJSON','attestationObject']))throw reject();
  const id=decode(credential.id,1024);if(!id.length)throw reject();
  const client=JSON.parse(utf8.decode(decode(credential.response.clientDataJSON,8192)));
  if(client.type!=='webauthn.create'||client.origin!==origin||client.crossOrigin!==undefined&&client.crossOrigin!==false||Object.hasOwn(client,'topOrigin')||!equal(decode(client.challenge,32),decode(challenge,32)))throw reject();
  const packed=decode(credential.response.attestationObject,8192),decoded=cbor(packed),att=decoded.value;
  if(decoded.end!==packed.length||!exactMap(att,['fmt','authData','attStmt'])||att.get('fmt')!=='none'||!exactMap(att.get('attStmt'),[]))throw reject();
  const data=att.get('authData');if(!Buffer.isBuffer(data)||data.length<56||!equal(data.subarray(0,32),sha(rpId))||(data[32]&0x45)!==0x45||(data[32]&0xa2)!==0||((data[32]&0x10)!==0&&(data[32]&0x08)===0))throw reject();
  const size=data.readUInt16BE(53),end=55+size;if(size!==id.length||end>=data.length||!equal(data.subarray(55,end),id))throw reject();
  const decodedKey=cbor(data,end),key=decodedKey.value;if(decodedKey.end!==data.length||!exactMap(key,[1,3,-1,-2,-3])||key.get(1)!==2||key.get(3)!==-7||key.get(-1)!==1||!Buffer.isBuffer(key.get(-2))||key.get(-2).length!==32||!Buffer.isBuffer(key.get(-3))||key.get(-3).length!==32)throw reject();
  const pub=createPublicKey({format:'jwk',key:{kty:'EC',crv:'P-256',x:key.get(-2).toString('base64url'),y:key.get(-3).toString('base64url')}});
  if(pub.asymmetricKeyType!=='ec'||pub.asymmetricKeyDetails?.namedCurve!=='prime256v1')throw reject();
  // Attestation none does not demonstrate key possession. This candidate is
  // not activated until a separate fresh signed assertion is verified.
  return Object.freeze({id:credential.id,accountId,userHandle,algorithm:-7,signCount:data.readUInt32BE(33),publicKeyPem:pub.export({type:'spki',format:'pem'})});
 }catch{throw reject();}
}
