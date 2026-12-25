// Ephemeral local test certificate: never a deployment trust key or credential.
import {generateKeyPairSync,randomBytes,createHash,sign} from 'node:crypto';
const tlv=(tag,...parts)=>{const body=Buffer.concat(parts);const size=body.length;let length;if(size<128)length=Buffer.from([size]);else if(size<256)length=Buffer.from([0x81,size]);else length=Buffer.from([0x82,size>>8,size&255]);return Buffer.concat([Buffer.from([tag]),length,body]);};
const seq=(...parts)=>tlv(0x30,...parts),integer=n=>tlv(2,Buffer.from([n])),oid=hex=>tlv(6,Buffer.from(hex,'hex'));
const pem=(label,der)=>`-----BEGIN ${label}-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`;
const date=value=>tlv(0x18,Buffer.from(value.toISOString().replace(/[-:T]/g,'').slice(0,14)+'Z'));
export function fixtureTls(host){
 const keys=generateKeyPairSync('ec',{namedCurve:'prime256v1'}),name=seq(tlv(0x31,seq(oid('550403'),tlv(0x0c,Buffer.from(host))))),alg=seq(oid('2a8648ce3d040302'));
 const now=Date.now(),tbs=seq(tlv(0xa0,integer(2)),integer(1),alg,name,seq(date(new Date(now-60_000)),date(new Date(now+24*60*60_000))),name,keys.publicKey.export({type:'spki',format:'der'}),tlv(0xa3,seq(seq(oid('551d11'),tlv(4,seq(tlv(0x82,Buffer.from(host))))))));
 return {cert:pem('CERTIFICATE',seq(tbs,alg,tlv(3,Buffer.from([0]),sign('sha256',tbs,keys.privateKey)))),key:keys.privateKey.export({type:'pkcs8',format:'pem'})};
}
export const sha=v=>createHash('sha256').update(v).digest('hex');
export const hexKey=key=>sha(key.export({type:'spki',format:'der'}));
export const asPem=key=>key.export({type:'spki',format:'pem'});
export const payload=value=>Buffer.from(JSON.stringify(Object.fromEntries(Object.keys(value).sort().map(key=>[key,value[key]]))));
export const signed=(privateKey,claim)=>({claim,signature:sign(null,payload(claim),privateKey).toString('base64url')});
export function localStageFixture({dbName,uri,replicaSet,jwtSecret,sdk={}}){
 const host='local-stage.fixture.invalid',issuer='https://'+host,stageKeys=generateKeyPairSync('ed25519'),providerKeys=generateKeyPairSync('ed25519'),authorityKeys=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
 const descriptor={kind:'staging',id:dbName.slice('aimagic_stage_'.length),issuer,reviewOrigin:issuer,callbackOrigin:issuer,rpId:host,databaseName:dbName,replicaSet,mongoUriSha256:sha(uri),databaseNonce:randomBytes(32).toString('base64url'),nativeJwtKeySha256:sha(jwtSecret),authorityIssuer:'https://independent.fixture.invalid',authorityAudience:'local-review',authorityKeySha256:hexKey(authorityKeys.publicKey),providerProjectId:'local-fixture-project',providerKeySha256:hexKey(providerKeys.publicKey),mailboxProfileTool:'GMAIL_FIXTURE_PROFILE',mailboxProfileVersion:'fixture-v1',mailboxProfileSchemaDigest:sha('fixture-schema'),issuedAt:Date.now()-1000,expiresAt:Date.now()+60*60_000};
 const proof=(scope,extra={})=>signed(providerKeys.privateKey,{...scope,issuedAt:Date.now()-1000,expiresAt:Date.now()+30_000,...extra});
 const input={descriptor,signature:signed(stageKeys.privateKey,descriptor).signature,stageTrustPublicKeyPem:asPem(stageKeys.publicKey),authorityPublicKeyPem:asPem(authorityKeys.publicKey),providerPublicKeyPem:asPem(providerKeys.publicKey),provider:{projectId:descriptor.providerProjectId,sdk,proveBinding:async scope=>proof(scope),proveMailbox:async scope=>proof(scope,{email:'fixture-mailbox@example.invalid'})},macKey:randomBytes(32),keyring:{fixture:randomBytes(32)},keyId:'fixture',reviewSessionKey:randomBytes(32),attemptSecret:randomBytes(32),tls:fixtureTls(host)};
 const resign=patch=>{const claim={...descriptor,...patch};return {...input,descriptor:claim,signature:signed(stageKeys.privateKey,claim).signature};};
 return {input,descriptor,resign,proof,authorityKeys,providerKeys,stageKeys,marker:{_id:'local-stage-v1',stageId:descriptor.id,nonce:descriptor.databaseNonce,databaseName:dbName,replicaSet,purpose:'synthetic-only',maintenance:false}};
}
