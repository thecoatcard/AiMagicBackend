import { CONNECTION_CALLBACK_PATH, CALLBACK_CORRELATION, exactCallbackOrigin, validConnectionPrincipal, createConnectionAttemptBroker } from './composioConnectionAttempts.js';
import { assertPrivateSession, resolveVerifiedConnection } from './composioConnectionProof.js';

const ID=/^[A-Za-z0-9_-]{1,128}$/;
const UUID=/^[a-f0-9-]{36}$/i;
const HASH=/^[a-f0-9]{64}$/;
const READ={readPreference:'primary',readConcern:{level:'majority'},timeoutMS:5000};

/**
 * Explicit stage-only composition. No environment toggle, native bearer or
 * local test flag can enable this in the default server. The host is responsible
 * for isolated DB/provider identity and independently authenticated browser authority.
 */
export function createStagingConnectionCapability({db,client,stage,attemptSecret,authorizeBrowserCallback,reauthorizeInstallation,now=Date.now}={}){
  const origin=exactCallbackOrigin(stage?.callbackOrigin);
  if(stage?.kind!=='staging'||!ID.test(stage.id??'')||!origin||stage.issuer!==origin||stage.reviewOrigin!==origin||
    stage.rpId!==new URL(origin).hostname||typeof db?.collection!=='function'||typeof client?.use!=='function'||
    typeof client?.connectedAccounts?.list!=='function'||!Buffer.isBuffer(attemptSecret)||attemptSecret.length!==32||
    typeof authorizeBrowserCallback!=='function'||typeof reauthorizeInstallation!=='function')return null;
  const collection=db.collection('composio_connection_attempts');
  const sessions=db.collection('composio_sessions');
  if(typeof collection?.createIndex!=='function'||typeof sessions?.findOne!=='function')return null;
  const broker=createConnectionAttemptBroker({collection,secret:attemptSecret,callbackOrigin:origin,now});
  let index;
  function ensureReady(){
    if(!index)index=Promise.resolve().then(()=>collection.createIndex({callbackCorrelationHash:1},{
      name:'unique_callback_correlation_v2',unique:true,partialFilterExpression:{callbackCorrelationHash:{$type:'string'}},
      writeConcern:{w:'majority'},maxTimeMS:5000
    })).then(()=>true).catch(error=>{index=null;throw error;});
    return index;
  }
  // The broker has already allocated the opaque correlation and immutable
  // identity. The exact URL is returned only to the broker for its durable CAS.
  async function registerCallback(binding){
    if(!validConnectionPrincipal(binding?.principal)||!UUID.test(binding.attemptId??'')||
      !CALLBACK_CORRELATION.test(binding.correlation??'')||!ID.test(binding.sessionId??'')||
      !HASH.test(binding.sessionPolicyFingerprint??'')||typeof binding.toolkit!=='string'||
      !Number.isFinite(Date.parse(binding.expiresAt))||Date.parse(binding.expiresAt)<=now()||
      !await ensureReady())return null;
    return origin+CONNECTION_CALLBACK_PATH+binding.correlation;
  }
  // No provider mutation, token redemption, guessed mailbox label, or caller
  // account ID. The exact expected connection is sourced from the broker record.
  async function resolveProvider({principal,toolkit,expectedAccountId,sessionId,sessionPolicyFingerprint}){
    if(!validConnectionPrincipal(principal)||!ID.test(expectedAccountId??'')||!ID.test(sessionId??'')||!HASH.test(sessionPolicyFingerprint??''))return null;
    const stored=await sessions.findOne({_id:principal.owner},READ);
    if(!stored||stored.setupClaim||stored.sessionId!==sessionId)return null;
    const signal=AbortSignal.timeout(10_000);
    const session=await client.use(sessionId,undefined,{signal,maxRetries:0});
    assertPrivateSession(session,principal.owner,sessionId);
    const proof=await resolveVerifiedConnection({sdk:client,session,owner:principal.owner,toolkit,expectedAccountId,signal});
    if(proof?.sessionId!==sessionId||proof.sessionPolicyFingerprint!==sessionPolicyFingerprint)return null;
    return proof;
  }
  return Object.freeze({
    ensureReady,
    connectionAttemptCapability:Object.freeze({broker,registerCallback}),
    callbackRoutesOptions:Object.freeze({broker,callbackOrigin:origin,authorizeBrowserCallback,reauthorizeInstallation,resolveProvider,ensureReady}),
  });
}

export { composioConnectionCallbackRoutes } from './composioConnectionCallbackRoutes.js';
