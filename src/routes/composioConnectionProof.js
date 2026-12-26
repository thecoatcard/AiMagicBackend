import { createHash } from 'node:crypto';

// The installed @composio/core exposes ToolRouterSession.sessionId.
function composioSessionId(session) {
  const value = session?.sessionId ?? session?.id;
  return typeof value === 'string' && value.trim() ? value : null;
}

// The Composio project API key can retrieve *any* session by ID. Treat the
// provider's own config.user_id as an independent ownership proof before any
// operation, in addition to our account-scoped Mongo record.
function scopeMismatch(reason) {
  return Object.assign(new Error('Connected-app session ownership could not be verified'), {
    code: 'COMPOSIO_ACCOUNT_SCOPE_MISMATCH', scopeReason: reason,
  });
}

function assertPrivateSessionIdentity(session, owner, expectedId) {
  const id = composioSessionId(session);
  const config = session?.config;
  const pinned = config?.connected_accounts;
  const unpinned = pinned === undefined || (pinned !== null &&
    typeof pinned === 'object' && !Array.isArray(pinned) &&
    Object.values(pinned).every(ids => Array.isArray(ids) && ids.length === 0));
  // Composio SHARED integrations can be accessed only if explicitly pinned
  // into a session. Neither supported product pins accounts, so fail closed
  // on any pin rather than let an accidental shared account be selected.
  if (!id || (expectedId !== undefined && id !== expectedId)) throw scopeMismatch('session_id');
  if (config?.user_id !== owner) throw scopeMismatch('provider_owner');
  if (!unpinned) throw scopeMismatch('pinned_accounts');
  return session;
}

function assertPrivateSession(session, owner, expectedId) {
  assertPrivateSessionIdentity(session, owner, expectedId);
  if (session.config?.instant !== false)
    throw scopeMismatch('instant_enabled');
  return session;
}

function toolkitConnectionState(isNoAuth, connection) {
  if (isNoAuth === true) return 'no-auth';
  if (isNoAuth !== false || typeof connection?.isActive !== 'boolean') return 'unknown';
  const account = connection.connectedAccount;
  if (account == null) return connection.isActive ? 'unknown' : 'disconnected';
  if (typeof account.id !== 'string' || !account.id.trim() || typeof account.status !== 'string') return 'unknown';
  if (account.status === 'ACTIVE') return connection.isActive ? 'connected' : 'unknown';
  if (connection.isActive) return 'unknown';
  if (['INITIALIZING', 'INITIATED'].includes(account.status)) return 'pending';
  if (['FAILED', 'EXPIRED', 'INACTIVE', 'REVOKED'].includes(account.status)) return 'disconnected';
  return 'unknown';
}
const exactSlug = /^[a-z][a-z0-9_-]{0,79}$/;
const MAX_TOOLKIT_CURSOR_LENGTH = 1024;

function validToolkitCursor(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_TOOLKIT_CURSOR_LENGTH;
}

async function exactToolkit(session, toolkit, { signal: outerSignal } = {}) {
  const deadline = AbortSignal.timeout(5_000);
  const signal = outerSignal ? AbortSignal.any([outerSignal, deadline]) : deadline;
  const seen = new Set();
  let cursor, match;
  for (let index = 0; index < 3; index++) {
    if (signal.aborted) return null;
    let page;
    try {
      page = await session.toolkits({ toolkits: [toolkit], limit: 2, ...(cursor ? { cursor } : {}) }, { signal, maxRetries: 0 });
    } catch (error) {
      if (signal.aborted) return null;
      throw error;
    }
    if (signal.aborted || !Array.isArray(page?.items)) return null;
    for (const item of page.items) {
      if (item?.slug !== toolkit) continue;
      if (match) return null;
      match = item;
    }
    cursor = page.cursor;
    if (cursor == null) {
      if (!match || (Number.isInteger(page.totalPages) && page.totalPages > index + 1)) return null;
      return match;
    }
    if (!validToolkitCursor(cursor) || seen.has(cursor)) return null;
    seen.add(cursor);
  }
  return null;
}

const immutable = value => Object.freeze(value);
const unknown = () => immutable({status:'unknown'});
function fingerprint(session) {
  // Only a digest of the independently verified policy travels to the action
  // ledger. Never return raw config or provider credential-bearing records.
  let nodes=0;
  const canonical=(value,depth=0)=>{
    if(++nodes>3000||depth>20)throw Error('Policy metadata too large');
    if(value===null||typeof value==='boolean'||typeof value==='string'||typeof value==='number')return value;
    if(Array.isArray(value))return value.map(v=>canonical(v,depth+1));
    if(typeof value!=='object')throw Error('Unknown policy metadata');
    return Object.fromEntries(Object.keys(value).sort().filter(k=>value[k]!==undefined).map(k=>[k,canonical(value[k],depth+1)]));
  };
  return createHash('sha256').update(JSON.stringify([session.configVersion??null,canonical(session.config)])).digest('hex');
}
function revision(value){
  if(typeof value!=='string'||value.length>80||
     !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value))return null;
  // Preserve the provider's exact revision string, including sub-millisecond
  // precision. Normalization via Date#toISOString would collapse revisions.
  return Number.isFinite(Date.parse(value))?value:null;
}
// Mutation preparation requires an actual stable provider revision. Read-only
// clients may still use a verified active account if the provider omits it.
function hasMutationConnectionProof(proof){
  return proof?.status==='connected'&&typeof proof.accountId==='string'&&
    revision(proof.connectionRevision)!==null&&/^[a-f0-9]{64}$/.test(proof.sessionPolicyFingerprint??'');
}

// Composio's authenticated PRIVATE list is the ownership boundary. SDK
// 0.33 can include the resolved deny-by-default shared ACL even on an
// explicitly PRIVATE account (ACLs are ignored for PRIVATE by the provider).
// Normalize only that exact default; never accept a SHARED marker,
// contradictory aliases, nonempty ACL, missing marker with ACL, or unknown shape.
function defaultEmptyAcl(acl,keys) {
  if(!acl||typeof acl!=='object'||Array.isArray(acl)||
    ![Object.prototype,null].includes(Object.getPrototypeOf(acl))||
    Object.keys(acl).length!==3||keys.some(k=>!Object.hasOwn(acl,k)))return false;
  const [all,allowed,denied]=keys.map(k=>acl[k]);
  return all===false&&Array.isArray(allowed)&&allowed.length===0&&Array.isArray(denied)&&denied.length===0;
}
function privateProviderScope(row) {
  const types=[row?.experimental?.accountType,row?.experimental?.account_type,row?.accountType,row?.account_type];
  if(types.some(v=>v!==undefined&&v!=='PRIVATE'))return 'type_mismatch';
  const acls=[row?.experimental?.aclConfigForShared,row?.experimental?.acl_config_for_shared];
  if(acls.every(v=>v==null))return 'private';
  if(!types.includes('PRIVATE'))return 'acl_mismatch';
  if(acls[0]!=null&&!defaultEmptyAcl(acls[0],['allowAllUsers','allowedUserIds','notAllowedUserIds']))return 'acl_mismatch';
  if(acls[1]!=null&&!defaultEmptyAcl(acls[1],['allow_all_users','allowed_user_ids','not_allowed_user_ids']))return 'acl_mismatch';
  return 'default_acl';
}
const isPrivateProviderAccount=row=>['private','default_acl'].includes(privateProviderScope(row));

function rowReason(owner,item,row) {
  const account=item.connection?.connectedAccount;
  if(row?.id!==account?.id||row?.toolkit?.slug!==item.slug)return 'provider_target_mismatch';
  if(row.status!==account.status)return 'provider_status_mismatch';
  if(row.isDisabled!==false||[row.is_disabled].some(v=>v!==undefined&&v!==false))return 'provider_account_disabled_unconfirmed';
  if([row.authConfig?.isDisabled,row.auth_config?.is_disabled].some(v=>v!==undefined&&v!==false))return 'provider_auth_config_disabled_unconfirmed';
  if(!isPrivateProviderAccount(row))return 'provider_private_scope_mismatch';
  // The SDK deprecates returned user_id. The server-owned PRIVATE and
  // userIds query is authoritative if omitted. Any contradiction denies.
  if([row.user_id,row.userId].some(v=>v!==undefined&&v!==owner))return 'provider_owner_mismatch';
  return null;
}

// Only closed categorical codes leave this helper. No raw provider fields,
// row/account/owner identifiers, exception messages or URL data.
function diagnostic(observer,code,count=1){
  try{if(Number.isSafeInteger(count)&&count>0)observer?.(code,count);}catch{}
}
async function listProofs(sdk,owner,items,signal,activeOnly,onDiagnostic){
  const wanted=new Map(items.map(item=>[item.connection.connectedAccount.id,item]));
  const seenIds=new Set(), proofs=new Map(), bad=new Set(), cursors=new Set();
  const incomplete=(code)=>{diagnostic(onDiagnostic,code,wanted.size);return {proofs:new Map(),bad,allowFallback:true};};
  let cursor;
  for(let n=0;n<10;n++){
    if(signal.aborted)return incomplete('provider_list_deadline');
    const page=await sdk.connectedAccounts.list({userIds:[owner],accountType:'PRIVATE',
      toolkitSlugs:[...new Set(items.map(i=>i.slug))],...(activeOnly?{statuses:['ACTIVE']}:{}) ,
      limit:100,...(cursor?{cursor}:{})},{signal,maxRetries:0});
    if(signal.aborted)return incomplete('provider_list_deadline');
    if(!Array.isArray(page?.items))return incomplete('provider_list_shape');
    for(const row of page.items){
      const item=wanted.get(row?.id);
      if(!item)continue;
      const reason=seenIds.has(row.id)?'provider_duplicate_row':rowReason(owner,item,row);
      if(reason){
        bad.add(row.id);diagnostic(onDiagnostic,reason);
        if(reason==='provider_private_scope_mismatch')
          diagnostic(onDiagnostic,privateProviderScope(row)==='type_mismatch'?'provider_account_type_mismatch':'provider_acl_scope_mismatch');
      }
      else {
        if(privateProviderScope(row)==='default_acl')diagnostic(onDiagnostic,'provider_private_default_acl_normalized');
        const updated=revision(row.updatedAt);
        // Contradictory raw/camel revision cannot authorize a mutation.
        const exactRevision=row.updated_at===undefined||revision(row.updated_at)===updated?updated:null;
        if(!exactRevision)diagnostic(onDiagnostic,'provider_revision_missing');
        proofs.set(row.id,{revision:exactRevision,providerStatus:row.status,observedAt:Date.now()});
      }
      seenIds.add(row.id);
    }
    if(page.nextCursor==null||page.nextCursor===''){
      if(Number.isInteger(page.totalPages)&&page.totalPages>n+1)return incomplete('provider_list_incomplete');
      for(const id of bad)proofs.delete(id);
      for(const id of wanted.keys())if(!seenIds.has(id))diagnostic(onDiagnostic,'provider_target_missing');
      return {proofs,bad,allowFallback:true};
    }
    if(!validToolkitCursor(page.nextCursor)||cursors.has(page.nextCursor))return incomplete('provider_list_incomplete');
    cursor=page.nextCursor;cursors.add(cursor);
  }
  return incomplete('provider_list_incomplete');
}

// If a provider's multi-toolkit filtering or pagination omits a row, a
// fresh exact single-toolkit request can establish independent proof. Keep
// the same private owner filters and complete-page/duplicate checks. Do NOT
// retry a known contradiction, and bound extra calls by six and the original
// shared deadline. No extra call for a single-toolkit status/execute check.
async function resolveGroupProofs(sdk,owner,group,signal,activeOnly,onDiagnostic){
  const found=await listProofs(sdk,owner,group.map(c=>c.item),signal,activeOnly,onDiagnostic);
  if(group.length<2||!found.allowFallback||signal.aborted)return found.proofs;
  const missing=group.filter(c=>!found.proofs.has(c.accountId)&&!found.bad.has(c.accountId)).slice(0,6);
  for(let i=0;i<missing.length&&!signal.aborted;i+=2){
    await Promise.all(missing.slice(i,i+2).map(async candidate=>{
      diagnostic(onDiagnostic,'provider_exact_scope_retry');
      try{
        const exact=await listProofs(sdk,owner,[candidate.item],signal,activeOnly,onDiagnostic);
        if(!signal.aborted&&!exact.bad.has(candidate.accountId)&&exact.proofs.has(candidate.accountId)){
          found.proofs.set(candidate.accountId,exact.proofs.get(candidate.accountId));
          diagnostic(onDiagnostic,'provider_exact_scope_recovered');
        }
      }catch{diagnostic(onDiagnostic,'provider_exact_scope_failed');}
    }));
  }
  return found.proofs;
}

// Batch and exact lookups share these same rules; caller-supplied catalogue
// rows are private server provider results, never renderer/model input.
async function resolveVerifiedConnections({sdk,session,owner,items,signal:outerSignal,onDiagnostic}){
  const result=new Map(), duplicates=new Set(), candidates=[], idCounts=new Map();
  try{assertPrivateSession(session,owner);}catch{diagnostic(onDiagnostic,'session_private_scope_unconfirmed');return result;}
  let sessionPolicyFingerprint;
  try{sessionPolicyFingerprint=fingerprint(session);}catch{diagnostic(onDiagnostic,'session_policy_unconfirmed');return result;}
  const sessionId=composioSessionId(session);
  const signal=outerSignal?AbortSignal.any([outerSignal,AbortSignal.timeout(5000)]):AbortSignal.timeout(5000);
  for(const item of items??[]){
    if(!exactSlug.test(item?.slug??''))continue;
    if(result.has(item.slug))duplicates.add(item.slug);
    result.set(item.slug,unknown());
    const state=toolkitConnectionState(item.isNoAuth,item.connection);
    const accountId=item.connection?.connectedAccount?.id;
    if(state==='unknown'){diagnostic(onDiagnostic,'provider_toolkit_state_unknown');continue;}
    if(state==='no-auth'&&item.connection?.connectedAccount!=null){diagnostic(onDiagnostic,'provider_toolkit_state_conflict');continue;}
    if(item.connection?.connectedAccount==null){
      if(state==='no-auth'||state==='disconnected')result.set(item.slug,immutable({status:state,owner,sessionId,toolkit:item.slug,sessionPolicyFingerprint}));
      continue;
    }
    if(typeof accountId!=='string'||!/^[A-Za-z0-9_-]{1,160}$/.test(accountId)){diagnostic(onDiagnostic,'provider_toolkit_account_invalid');continue;}
    candidates.push({item,state,accountId});
    idCounts.set(accountId,(idCounts.get(accountId)??0)+1);
  }
  const eligible=candidates.filter(c=>!duplicates.has(c.item.slug)&&idCounts.get(c.accountId)===1);
  for(const activeOnly of [true,false]){
    const group=eligible.filter(c=>(c.state==='connected')===activeOnly);
    if(!group.length)continue;
    const proof=await resolveGroupProofs(sdk,owner,group,signal,activeOnly,onDiagnostic);
    for(const {item,state,accountId} of group){
      if(!proof.has(accountId))continue;
      result.set(item.slug,immutable({status:state,owner,sessionId,toolkit:item.slug,accountId,
        connectionRevision:proof.get(accountId).revision,providerStatus:proof.get(accountId).providerStatus,
        observedAt:proof.get(accountId).observedAt,sessionPolicyFingerprint}));
    }
  }
  for(const slug of duplicates){diagnostic(onDiagnostic,'provider_duplicate_toolkit');result.set(slug,unknown());}
  return result;
}
async function resolveVerifiedConnection({sdk,session,owner,toolkit,expectedAccountId,signal,onDiagnostic}){
  try{assertPrivateSession(session,owner);}catch{diagnostic(onDiagnostic,'session_private_scope_unconfirmed');return unknown();}
  if(typeof toolkit!=='string'||!exactSlug.test(toolkit))return unknown();
  const item=await exactToolkit(session,toolkit,{signal});
  if(!item||signal?.aborted){diagnostic(onDiagnostic,'provider_exact_toolkit_unconfirmed');return unknown();}
  const proof=(await resolveVerifiedConnections({sdk,session,owner,items:[item],signal,onDiagnostic})).get(toolkit)??unknown();
  if(expectedAccountId!==undefined&&proof.accountId!==expectedAccountId){diagnostic(onDiagnostic,'provider_expected_account_mismatch');return unknown();}return proof;
}

export {resolveVerifiedConnection,resolveVerifiedConnections,hasMutationConnectionProof,composioSessionId,scopeMismatch,assertPrivateSessionIdentity,
  assertPrivateSession,toolkitConnectionState,exactToolkit,exactSlug,validToolkitCursor,isPrivateProviderAccount};
