import { describe,expect,it } from 'vitest';
import { createHash,generateKeyPairSync,randomBytes,sign } from 'node:crypto';
import { createIndependentReviewAuthority,verifyReviewRegistration } from '../../src/services/composioReviewEnrollment.js';
const origin='https://review.fixture.invalid',rpId='review.fixture.invalid',stageId='isolated-fixture',issuer='https://independent.fixture.invalid',audience='review-stage-fixture';
const keys=generateKeyPairSync('ec',{namedCurve:'prime256v1'}),publicKeyPem=keys.publicKey.export({type:'spki',format:'pem'});
const challenge=randomBytes(32).toString('base64url'),userHandle=randomBytes(32).toString('base64url'),credentialId=randomBytes(32).toString('base64url'),accountId='a'.repeat(24);
const sha=x=>createHash('sha256').update(x).digest();
const header=(m,n)=>n<24?Buffer.from([(m<<5)|n]):n<=255?Buffer.from([(m<<5)|24,n]):Buffer.from([(m<<5)|25,n>>8,n&255]);
const cbor=v=>typeof v==='number'?header(v>=0?0:1,v>=0?v:-1-v):typeof v==='string'?Buffer.concat([header(3,Buffer.byteLength(v)),Buffer.from(v)]):Buffer.isBuffer(v)?Buffer.concat([header(2,v.length),v]):v instanceof Map?Buffer.concat([header(5,v.size),...[...v].flatMap(([k,x])=>[cbor(k),cbor(x)])]):null;
function registration({flags=0x45,client={},rp=rpId,fmt='none',key=keys.publicKey.export({format:'jwk'})}={}){
 const id=Buffer.from(credentialId,'base64url'),data=Buffer.alloc(55);sha(rp).copy(data);data[32]=flags;data.writeUInt16BE(id.length,53);
 const cose=cbor(new Map([[1,2],[3,-7],[-1,1],[-2,Buffer.from(key.x,'base64url')],[-3,Buffer.from(key.y,'base64url')]]));
 const att=cbor(new Map([['fmt',fmt],['authData',Buffer.concat([data,id,cose])],['attStmt',new Map()]]));
 return {id:credentialId,rawId:credentialId,type:'public-key',response:{clientDataJSON:Buffer.from(JSON.stringify({type:'webauthn.create',challenge,origin,crossOrigin:false,...client})).toString('base64url'),attestationObject:att.toString('base64url')}};
}
describe('independent review bootstrap and strict passkey registration',()=>{
 it('strictly binds signed external authority proof to exact purpose, stage, account, lifetime and nonce',()=>{
  const now=Date.now(),authority=createIndependentReviewAuthority({issuer,audience,publicKeyPem});
  const claims={iss:issuer,aud:audience,sub:'verified-human-opaque-id',accountId,purpose:'enroll',nonce:challenge,origin,stageId,iat:Math.floor(now/1000),exp:Math.floor(now/1000)+60,jti:randomBytes(24).toString('base64url'),assurance:'independent-human-verified-v1'};
  const token=(c,h={alg:'ES256',typ:'aimagic-review-bootstrap+jwt'})=>{const p=Buffer.from(JSON.stringify(h)).toString('base64url')+'.'+Buffer.from(JSON.stringify(c)).toString('base64url');return p+'.'+sign('sha256',Buffer.from(p),{key:keys.privateKey,dsaEncoding:'ieee-p1363'}).toString('base64url');};
  const expected={nonce:challenge,purpose:'enroll',origin,stageId,now};
  expect(authority.consumeBootstrap({proof:token(claims),...expected})).toMatchObject({issuer,accountId,subject:claims.sub,purpose:'enroll',nonce:challenge,proofId:claims.jti});
  for(const bad of [{purpose:'recover'},{origin:'https://other.invalid'},{stageId:'other'},{nonce:'wrong'},{iss:'https://mailbox.invalid'},{accountId:'email@example.invalid'},{assurance:'mailbox-otp'},{exp:claims.iat-1},{exp:claims.iat+600}])expect(()=>authority.consumeBootstrap({proof:token({...claims,...bad}),...expected})).toThrow();
  expect(()=>authority.consumeBootstrap({proof:token(claims,{alg:'none'}),...expected})).toThrow();
  expect(()=>authority.consumeBootstrap({proof:token(claims).slice(0,-5)+'xxxxx',...expected})).toThrow();
 });
 it('accepts only exact registration challenge, origin/RP, ES256, UP+UV and canonical bounded attestation',()=>{
  const base={credential:registration(),challenge,origin,rpId,userHandle,accountId};
  const result=verifyReviewRegistration(base);expect(result).toMatchObject({id:credentialId,accountId,userHandle,algorithm:-7,signCount:0});
  expect(result.publicKeyPem).toBe(publicKeyPem);
  for(const p of [{flags:0x41},{flags:0x44},{flags:0xc5},{client:{origin:'https://other.invalid'}},{client:{challenge:'wrong'}},{client:{crossOrigin:true}},{rp:'other.invalid'},{fmt:'packed'}])expect(()=>verifyReviewRegistration({...base,credential:registration(p)})).toThrow();
  const altered=registration();altered.rawId=randomBytes(32).toString('base64url');expect(()=>verifyReviewRegistration({...base,credential:altered})).toThrow();
 });
});
