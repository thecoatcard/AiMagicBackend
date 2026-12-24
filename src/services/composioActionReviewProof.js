import { createHash, createPublicKey, timingSafeEqual, verify } from 'node:crypto';

const bad = () => new Error('ACTION_REVIEW_PROOF_INVALID');
const equal = (a,b) => a.length === b.length && timingSafeEqual(a,b);
function decode(value,max) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value) || value.length > max*2) throw bad();
  const bytes=Buffer.from(value,'base64url');
  if (bytes.length>max || bytes.toString('base64url')!==value) throw bad();
  return bytes;
}

// ES256 assertions only. Credentials come from a separately trusted enrollment
// registry, never an ordinary access bearer or an installation-supplied key.
export function verifyActionAssertion({ assertion, credential, challenge, origin, rpId, accountId }) {
  try {
    const url=new URL(origin);
    if (url.protocol!=='https:' || url.origin!==origin || !(url.hostname===rpId||url.hostname.endsWith('.'+rpId)) ||
        credential?.accountId!==accountId || credential.status!=='active' || credential.independentEnrollment!==true ||
        credential.algorithm!==-7 || assertion?.id!==credential.id ||
        assertion?.type!=='public-key') throw bad();
    if (assertion.rawId!==assertion.id) throw bad();
    decode(assertion.id,1024);
    const raw=decode(assertion.response.clientDataJSON,8192);
    const client=JSON.parse(raw.toString('utf8'));
    if (client.type!=='webauthn.get'||client.origin!==origin||client.crossOrigin===true ||
        Object.hasOwn(client,'topOrigin') || !equal(decode(client.challenge,128),decode(challenge,128))) throw bad();
    if (client.crossOrigin!==undefined && client.crossOrigin!==false) throw bad();
    if (assertion.response.userHandle!=null &&
        !equal(decode(assertion.response.userHandle,128),decode(credential.userHandle,128))) throw bad();
    const data=decode(assertion.response.authenticatorData,1024);
    // No attested credential data or extensions in this narrow assertion profile.
    // UP and UV both required. Backup eligibility/state flags are allowed and
    // recorded by the credential registry, not accepted as proof on their own.
    if (data.length!==37 || !equal(data.subarray(0,32),createHash('sha256').update(rpId).digest()) ||
        (data[32]&0x05)!==0x05 || (data[32]&0xe2)!==0 || ((data[32]&0x10)!==0&&(data[32]&0x08)===0)) throw bad();
    const count=data.readUInt32BE(33);
    if (!Number.isSafeInteger(credential.signCount)||credential.signCount<0 ||
        ((credential.signCount!==0||count!==0)&&count<=credential.signCount)) throw bad();
    const key=createPublicKey(credential.publicKeyPem);
    if (key.asymmetricKeyType!=='ec'||key.asymmetricKeyDetails?.namedCurve!=='prime256v1') throw bad();
    const signed=Buffer.concat([data,createHash('sha256').update(raw).digest()]);
    if(!verify('sha256',signed,key,decode(assertion.response.signature,128))) throw bad();
    return Object.freeze({credentialId:credential.id,previousSignCount:credential.signCount,signCount:count});
  } catch { throw bad(); }
}

// Escaped exact payload preview. No scripts, HTML from tools, links, templates,
// active attachments or external resources. The server route must require its
// separately authenticated review session and validate origin/CSRF before
// retrieving the envelope or passing a WebAuthn assertion to the ledger.
export const REVIEW_HEADERS=Object.freeze({
  'Cache-Control':'private, no-store',
  'Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options':'nosniff',
  'Referrer-Policy':'no-referrer',
  'X-Frame-Options':'DENY',
});
const escape=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'","&#39;");
export function renderExactReview({tool,target,version,args}) {
  return '<!doctype html><html lang="en"><meta charset="utf-8"><title>Review connected action</title><h1>Review connected action</h1><p>Tool: '+escape(tool)+'</p><p>Account: '+escape(target)+'</p><p>Version: '+escape(version)+'</p><h2>Exact arguments</h2><pre>'+escape(JSON.stringify(args,null,2))+'</pre></html>';
}

