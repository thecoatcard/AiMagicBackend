import {createHash} from 'node:crypto';
import {resolveVerifiedConnection,hasMutationConnectionProof} from '../routes/composioConnectionProof.js';
import {readOnlyConnectionProofAllowed} from './readOnlyProjectConnection.js';
import Ajv from 'ajv';
import { researchScheduledIndiaNews, researchScheduledTopicNews } from './flowScheduledNews.js';
import { SCHEDULED_JOB_EMAIL_SCOPE, validatedCloudScope } from './flowScheduledCapabilities.js';
import { getDb } from '../db/client.js';
import { getUser } from '../db/users.js';
import { exactComposioSchema } from '../routes/composioDiscovery.js';
import { composio, assertPrivateSession, exactToolkit, toolkitConnectionState,
  useExplicitLegacyExecution, readOnlyMetadata, composioStatus } from '../routes/composio.js';

// Cloud automations have an independent, explicit consent boundary. This is a
// deliberately narrow deterministic reader, not an unattended chat/tool router.
export const FLOW_SCHEDULED_GMAIL_SCOPE = SCHEDULED_JOB_EMAIL_SCOPE;
const FETCH_TOOL = 'GMAIL_FETCH_EMAILS';
const OWNER_ID = /^[a-f0-9]{24}$/;
const CONNECTION_ID = /^[A-Za-z0-9_-]{1,256}$/;
const TIMEOUT_MS = 30_000;
const DB_READ = { readPreference: 'primary', readConcern: { level: 'majority' }, timeoutMS: 5000 };
const own = (object,key) => Object.hasOwn(object ?? {},key);
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

const fault = (code, summary, { retryable = false, status = 'failed' } = {}) => Object.assign(new Error(summary), {
  scheduledCode: code, summary, retryable, scheduledStatus: status,
});
const connectionRequired = () => fault('FLOW_SCHEDULED_CONNECTION_REQUIRED',
  'Could not verify the originally authorized personal Gmail connection. Reconnect your own Gmail and review the scheduled task.');
const cancelled = () => fault('FLOW_SCHEDULED_CANCELLED',
  'This run was cancelled or its execution lease was no longer valid.');
const unavailable = () => fault('FLOW_SCHEDULED_UNAVAILABLE',
  'The scheduled Gmail read is temporarily unavailable. No mail was changed.', { retryable: true });
const reviewRequired = () => fault('FLOW_SCHEDULED_REVIEW_REQUIRED',
  'This scheduled task cannot run unattended. Use the app to review the action. No mail was changed.');

const validGmailScope=scope=>validatedCloudScope(scope)?.app==='gmail';
function validOwner(accountId,email) {
  return typeof accountId === 'string' && OWNER_ID.test(accountId)
    && typeof email === 'string' && email.length <= 320 && email === email.toLowerCase().trim()
    && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email);
}
function checkAbort(signal) {
  if (signal?.aborted) throw cancelled();
}
function validateScopedTask(task) {
  if (!task || !validOwner(task.accountId,task.accountEmail)) throw connectionRequired();
  if (!validGmailScope(task.scope)) throw reviewRequired();
  // Never silently select a replacement mailbox when a scheduled task was
  // authorized against a different connection or an old record lacks binding.
  if (typeof task.connectionId !== 'string' || !CONNECTION_ID.test(task.connectionId)) throw connectionRequired();
}
async function checkLease(assertLease, signal) {
  checkAbort(signal);
  if (typeof assertLease !== 'function') throw cancelled();
  if (await assertLease() !== true) throw cancelled();
  checkAbort(signal);
}

// The provider's list endpoint is scoped PRIVATE + owner + Gmail + ACTIVE.
// Verify every page, exact selected identifier and unique active connection.
// Never return credential-bearing provider rows or use a default account.
async function solePrivateGmail(sdk, owner, selected, signal) {
  if (toolkitConnectionState(selected?.isNoAuth,selected?.connection) !== 'connected') throw connectionRequired();
  const selectedId=selected?.connection?.connectedAccount?.id;
  if (typeof selectedId !== 'string' || !CONNECTION_ID.test(selectedId)) throw connectionRequired();
  let cursor=null;
  const seen=new Set(),ids=new Set();
  for (let i=0;i<3;i++) {
    checkAbort(signal);
    const page=await sdk.connectedAccounts.list({
      userIds:[owner],accountType:'PRIVATE',toolkitSlugs:['gmail'],statuses:['ACTIVE'],limit:100,
      ...(cursor ? {cursor} : {}),
    },{signal,maxRetries:0});
    checkAbort(signal);
    if (!Array.isArray(page?.items) || page.items.length>100) throw connectionRequired();
    for (const account of page.items) {
      const accountType=account?.experimental?.accountType;
      // The provider filters are independent of the session selection. If the
      // provider returns conflicting owner metadata, or an unverified row,
      // it is ambiguous and we do not try to choose another account.
      if (account?.toolkit?.slug!=='gmail' || typeof account.id!=='string' || !CONNECTION_ID.test(account.id)
          || (accountType!==undefined && accountType!=='PRIVATE')
          || (account.userId!==undefined && account.userId!==owner)
          || (account.user_id!==undefined && account.user_id!==owner)
          || account.status!=='ACTIVE' || account.isDisabled!==false) throw connectionRequired();
      if(ids.has(account.id))throw connectionRequired();
      ids.add(account.id);
      if(ids.size>1)throw connectionRequired();
    }
    cursor=page.nextCursor;
    if(cursor==null || cursor==='') {
      if(ids.size!==1 || !ids.has(selectedId))throw connectionRequired();
      return selectedId;
    }
    if(typeof cursor!=='string'||cursor.length>1024||seen.has(cursor))throw connectionRequired();
    seen.add(cursor);
  }
  throw connectionRequired();
}

function concreteVersion(value) {
  return typeof value==='string'&&/^[A-Za-z0-9._:-]{1,80}$/.test(value)&&value.toLowerCase()!=='latest';
}
function metadataOnlyArgs(metadata,scope) {
  if(!validGmailScope(scope))throw reviewRequired();
  if(metadata?.slug!==FETCH_TOOL || metadata?.toolkit?.slug!=='gmail'||!concreteVersion(metadata.version)
      || !readOnlyMetadata(metadata,FETCH_TOOL))throw reviewRequired();
  const exact=exactComposioSchema(FETCH_TOOL,metadata);
  const schema=exact.inputSchema;
  if(exact.schemaStatus!=='available'||!plain(schema?.properties))throw reviewRequired();
  // Public Composio metadata-only Gmail fetch uses these exact fields.
  // Do not omit a redaction control or substitute a different tool/schema.
  const args={query:scope.query,max_results:scope.limit,include_payload:false,verbose:false};
  if(!Object.keys(args).every(key=>own(schema.properties,key)))throw reviewRequired();
  if(Array.isArray(schema.required) && schema.required.includes('user_id') && own(schema.properties,'user_id'))args.user_id='me';
  let valid;
  try {
    const ajv=new Ajv({strict:false,allErrors:false,validateFormats:false,coerceTypes:false,useDefaults:false,removeAdditional:false});
    valid=ajv.compile(schema)(args);
  }catch{throw reviewRequired();}
  if(!valid)throw reviewRequired();
  return args;
}

const MAX_SUMMARY_BYTES=1150;
const MAX_DISPLAY_ROWS=6;
function textField(value,limit) {
  if(typeof value!=='string')return '';
  return value.normalize('NFKC').replace(/[\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2060-\u206f]/g,' ')
    .replace(/<[^>]*>/g,' ').replace(/https?:\/\/\S+/gi,'[link omitted]')
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi,'[address omitted]')
    .replace(/\b(?:otp|verification code|password|secret|token|code)\s*[:=]\s*\S+/gi,'[code omitted]')
    .replace(/\b(?:sk-|ghp_|gho_|AIza|cmp_)[A-Za-z0-9_-]{10,}/g,'[secret omitted]')
    .replace(/\b\d{6,}\b/g,'[number omitted]').replace(/[*_\x60\[\]<>]/g,' ')
    .replace(/\s+/g,' ').trim().slice(0,limit);
}
function senderDomain(value) {
  if(typeof value!=='string')return '';
  const domain=value.match(/@([a-z0-9.-]+\.[a-z]{2,})(?:>|\s|$)/i)?.[1];
  return domain ? domain.toLowerCase().slice(0,100) : '';
}
function safeDate(value,now,maxAgeMs=36*60*60_000,futureToleranceMs=5*60_000) {
  if(typeof value!=='string' || value.length>80)return '';
  const ms=Date.parse(value);
  if(!Number.isFinite(ms)||ms>now+futureToleranceMs||ms<now-maxAgeMs)return '';
  return new Date(ms).toISOString().replace('T',' ').slice(0,16)+' UTC';
}
function classifySubject(subject) {
  if(/\b(?:interview|assessment|coding test|technical round|recruiter)\b/i.test(subject))return 'Possible interview or assessment';
  if(/\b(?:application|recruit(?:ing|ment|er))\b/i.test(subject))return 'Application-related';
  return 'Other matched subject';
}
function summarizeMessages(data,now,scope) {
  const jobCheck=scope.operation===FLOW_SCHEDULED_GMAIL_SCOPE.operation;
  if(!plain(data)||!Array.isArray(data.messages)||data.messages.length>scope.limit)
    throw fault('FLOW_SCHEDULED_RESULT_UNKNOWN','Gmail returned an unrecognized response. The result could not be confirmed.',{status:'unknown'});
  const count=data.messages.length;
  if(count===0) {
    if(typeof data.nextPageToken==='string'&&data.nextPageToken)throw fault('FLOW_SCHEDULED_RESULT_UNKNOWN','Gmail returned an incomplete result. No conclusion can be confirmed.',{status:'unknown'});
    return jobCheck?'No potentially relevant application, interview, assessment or recruiter email matched the authorized last-day subject filter. No other mail was checked.':'No Gmail metadata matched the authorized last-day filter. No other mail was checked.';
  }
  const rows=[],seen=new Set();
  for(const item of data.messages) {
    if(!plain(item))throw fault('FLOW_SCHEDULED_RESULT_UNKNOWN','Gmail returned an unrecognized message list. The result could not be confirmed.',{status:'unknown'});
    // Do not inspect or store message bodies, previews, tokens, attachments,
    // recipients, or thread contents even when the provider returns extra data.
    const id=typeof item.messageId==='string'&&/^[a-zA-Z0-9_-]{1,160}$/.test(item.messageId)?item.messageId:null;
    if(!id||seen.has(id))continue;
    seen.add(id);
    if(jobCheck&&!/\b(?:application|interview|assessment|recruiter)\b/i.test(item.subject??''))continue;
    if(!jobCheck){
      const subjectRaw=typeof item.subject==='string'?item.subject.toLowerCase():'';
      const senderRaw=typeof item.sender==='string'?item.sender.toLowerCase():'';
      const addresses=senderRaw.match(/[a-z0-9.+_-]+@[a-z0-9.-]+\.[a-z]{2,24}/gi)||[];
      const matches=scope.filter==='subject'?subjectRaw.includes(scope.value.toLowerCase()):addresses.length===1&&addresses[0]===scope.value.toLowerCase();
      // The provider query and local metadata must agree; do not disclose rows
      // outside the exact scope, even if the provider returns extras.
      if(!matches)continue;
    }
    const subject=textField(item.subject,110),date=safeDate(item.messageTimestamp,now,24*60*60_000,0),domain=senderDomain(item.sender);
    if(!subject||!date)continue;
    const kind=jobCheck?classifySubject(subject):'Matched email';
    rows.push({subject,date,domain,kind});
  }
  rows.sort((a,b)=>(a.kind==='Possible interview or assessment'?0:1)-(b.kind==='Possible interview or assessment'?0:1)||b.date.localeCompare(a.date));
  const summary=[jobCheck?'Gmail matched '+rows.length+' potentially relevant email'+(rows.length===1?'':'s')+' in the authorized last-day subject filter. This is a subject-level check, not confirmation of an interview, company match, or deadline.':'Gmail returned '+count+' email metadata row'+(count===1?'':'s')+'; '+rows.length+' verified within the authorized last-day filter. Metadata only.'];
  let shown=0;
  for(const row of rows.slice(0,MAX_DISPLAY_ROWS)) {
    const line='- '+row.kind+': '+row.subject+'  -  '+(row.domain?row.domain+', ':'')+row.date;
    if(Buffer.byteLength(summary.join('\n')+'\n'+line)>MAX_SUMMARY_BYTES-260)break;
    summary.push(line);shown++;
  }
  if(rows.length<count)summary.push(jobCheck?'Some provider metadata was incomplete or outside the authorized subject/date filter and was omitted.':'Some provider metadata was incomplete or outside the requested filter and was omitted.');
  if(rows.length>shown || data.nextPageToken || count===scope.limit)summary.push('Only a bounded first page and summary are shown; more matches may exist.');
  summary.push('No email bodies were requested and no messages were sent, changed, or marked read.');
  return summary.join('\n');
}

const defaultEnabled = () => process.env.FLOW_SCHEDULED_TASKS_ENABLED==='true';
export function createFlowScheduledExecutor({
  enabled=defaultEnabled, getAccount=(email)=>getUser(email,{authOnly:true}), getDatabase=getDb,
  getSdk=composio, now=Date.now, fetchImpl=globalThis.fetch,
}={}) {
  async function resolveConnection({accountId,accountEmail,signal}) {
    checkAbort(signal);
    if(!enabled())throw fault('FLOW_SCHEDULED_DISABLED','Cloud scheduled tasks are disabled.');
    if(!validOwner(accountId,accountEmail))throw connectionRequired();
    const account=await getAccount(accountEmail);
    checkAbort(signal);
    if(!account||account.status!=='active'||String(account._id)!==accountId||String(account.email).toLowerCase()!==accountEmail)
      throw connectionRequired();
    const owner='aimagic_'+accountId;
    const sdk=getSdk();if(!sdk)throw unavailable();
    const db=await getDatabase();
    checkAbort(signal);
    const saved=await db.collection('composio_sessions').findOne({_id:owner},DB_READ);
    checkAbort(signal);
    // Cloud executions never create, adopt, migrate or update an integration session.
    if(!saved||saved.setupClaim||typeof saved.sessionId!=='string'||!saved.sessionId.trim())throw connectionRequired();
    if(typeof sdk.use!=='function')throw unavailable();
    let session;
    try{
      session=await sdk.use(saved.sessionId,undefined,{signal,maxRetries:0});
      checkAbort(signal);
      assertPrivateSession(session,owner,saved.sessionId);
    }catch(error){
      if(signal?.aborted)throw cancelled();if(error?.scheduledCode)throw error;
      if(error?.code==='COMPOSIO_ACCOUNT_SCOPE_MISMATCH'||[401,403,404].includes(composioStatus(error)))throw connectionRequired();
      throw unavailable();
    }
    // Prefer the existing version-pinned explicit execution only when the
    // independently verified session permits it. Never bypass router hooks,
    // policies, multi-account selection, or unknown config in unattended work.
    if(session.config?.instant!==false||!useExplicitLegacyExecution(session))throw reviewRequired();
    const selected=await exactToolkit(session,'gmail',{signal});
    const connectionId=await solePrivateGmail(sdk,owner,selected,signal);
    const proof=await resolveVerifiedConnection({sdk,session,owner,toolkit:'gmail',expectedAccountId:connectionId,signal});
    if(!hasMutationConnectionProof(proof)||proof.accountId!==connectionId||!await readOnlyConnectionProofAllowed(db,proof))throw connectionRequired();
    checkAbort(signal);
    return {owner,sdk,session,sessionId:saved.sessionId,db,connectionId,connectionRevision:proof.connectionRevision,sessionPolicyFingerprint:proof.sessionPolicyFingerprint};
  }
  async function resolveFlowScheduledGmailConnection({accountId,accountEmail,scope=FLOW_SCHEDULED_GMAIL_SCOPE,signal}={}) {
    if(!validGmailScope(scope))throw reviewRequired();
    const timeout=AbortSignal.timeout(TIMEOUT_MS);
    const combined=signal?AbortSignal.any([signal,timeout]):timeout;
    const {connectionId,sdk,sessionId,connectionRevision,sessionPolicyFingerprint}=await resolveConnection({accountId,accountEmail,signal:combined});
    if(typeof sdk.tools?.getRawComposioToolBySlug!=='function'||typeof sdk.tools?.execute!=='function')throw unavailable();
    // Creation verifies tool capability and schema only; it never reads mail.
    const metadata=await sdk.tools.getRawComposioToolBySlug(FETCH_TOOL,undefined,{signal:combined,maxRetries:0});
    checkAbort(combined);metadataOnlyArgs(metadata,scope);
    return {connectionId,sessionId,connectionRevision,sessionPolicyFingerprint,toolVersion:metadata.version,schemaDigest:createHash('sha256').update(JSON.stringify(exactComposioSchema(FETCH_TOOL,metadata).inputSchema)).digest('hex')};
  }
  async function executeFlowScheduledRun({task,run,signal,assertLease,beginDispatch}={}) {
    let dispatched=false,stage='verification';
    const timeout=AbortSignal.timeout(TIMEOUT_MS);
    const combined=signal?AbortSignal.any([signal,timeout]):timeout;
    try {
      if(!enabled())throw fault('FLOW_SCHEDULED_DISABLED','Cloud scheduled tasks are disabled.');
      const scope=validatedCloudScope(task?.scope);
      if(scope?.app==='web'){
        if(!validOwner(task.accountId,task.accountEmail)||task.connectionId!=null)throw reviewRequired();
        await checkLease(assertLease,combined);
        const account=await getAccount(task.accountEmail);
        if(!account||account.status!=='active'||String(account._id)!==task.accountId||String(account.email).toLowerCase()!==task.accountEmail)throw reviewRequired();
        await checkLease(assertLease,combined);
        if(typeof beginDispatch!=='function'||await beginDispatch()!==true)throw cancelled();
        dispatched=true;checkAbort(combined);
        let result;
        try{result=scope.operation==='india_daily_news'?await researchScheduledIndiaNews({signal:combined,now:now(),fetchImpl}):await researchScheduledTopicNews({scope,signal:combined,now:now(),fetchImpl});}
        catch{checkAbort(combined);result={status:'failed',summary:'The public news feeds could not be verified.',error:'FLOW_SCHEDULED_NEWS_UNAVAILABLE',retryable:false};}
        await checkLease(assertLease,combined);
        return result;
      }
      validateScopedTask(task);
      await checkLease(assertLease,combined);
      const context=await resolveConnection({accountId:task.accountId,accountEmail:task.accountEmail,signal:combined});
      if(context.connectionId!==task.connectionId||context.sessionId!==task.connectionBinding?.sessionId||context.connectionRevision!==task.connectionBinding?.connectionRevision||context.sessionPolicyFingerprint!==task.connectionBinding?.sessionPolicyFingerprint)throw connectionRequired();
      const {sdk,owner,sessionId}=context;
      if(typeof sdk.tools?.getRawComposioToolBySlug!=='function'||typeof sdk.tools?.execute!=='function')throw unavailable();
      await checkLease(assertLease,combined);
      const metadata=await sdk.tools.getRawComposioToolBySlug(FETCH_TOOL,undefined,{signal:combined,maxRetries:0});
      const args=metadataOnlyArgs(metadata,scope);
      if(metadata.version!==task.connectionBinding?.toolVersion||createHash('sha256').update(JSON.stringify(exactComposioSchema(FETCH_TOOL,metadata).inputSchema)).digest('hex')!==task.connectionBinding?.schemaDigest)throw connectionRequired();
      // Recheck the saved binding, active account and a fresh provider session
      // after metadata retrieval. A disconnect, replacement or policy change
      // during verification must not reach the mailbox.
      const current=await resolveConnection({accountId:task.accountId,accountEmail:task.accountEmail,signal:combined});
      if(current.owner!==owner||current.sessionId!==sessionId||current.connectionId!==task.connectionId||current.connectionRevision!==context.connectionRevision||current.sessionPolicyFingerprint!==context.sessionPolicyFingerprint)throw connectionRequired();
      await checkLease(assertLease,combined);
      if(typeof beginDispatch!=='function'||await beginDispatch()!==true)throw cancelled();
      checkAbort(combined);stage='read';
      dispatched=true;
      const outcome=await current.sdk.tools.execute(FETCH_TOOL,{userId:owner,connectedAccountId:task.connectionId,version:metadata.version,arguments:args,allowTracing:false},{signal:combined,maxRetries:0});
      await checkLease(assertLease,combined);
      if(outcome?.successful===false)return {status:'failed',summary:'Gmail rejected the scheduled read. No mail was changed.',error:'FLOW_SCHEDULED_READ_FAILED',retryable:false};
      if(outcome?.successful!==true||(outcome.resultType!==undefined&&outcome.resultType!=='completed'))
        return {status:'unknown',summary:'Gmail did not confirm the read result. Check the mailbox in the app.',error:'FLOW_SCHEDULED_RESULT_UNKNOWN',retryable:false};
      return {status:'succeeded',summary:summarizeMessages(outcome.data,now(),scope),retryable:false};
    }catch(error) {
      // Never return/log provider error bodies, account objects, arguments or
      // message content. Cancellation is a closed outcome without another read.
      if(signal?.aborted||error?.scheduledCode==='FLOW_SCHEDULED_CANCELLED')
        return {status:'failed',summary:'This scheduled read was cancelled or its execution lease expired.',error:'FLOW_SCHEDULED_CANCELLED',retryable:false};
      if(error?.scheduledCode)
        return {status:error.scheduledStatus,summary:error.summary,error:error.scheduledCode,retryable:error.retryable===true&&!dispatched};
      const status=composioStatus(error);
      if(status===401||status===403||status===404)
        return {status:'failed',summary:connectionRequired().summary,error:'FLOW_SCHEDULED_CONNECTION_REQUIRED',retryable:false};
      if(status===429)
        return {status:'failed',summary:'The connected-app usage limit was reached. No mail was changed.',error:'FLOW_SCHEDULED_LIMIT',retryable:false};
      if(dispatched||stage==='read')return {status:'unknown',summary:'The Gmail read result was not confirmed. Check the mailbox in the app.',error:'FLOW_SCHEDULED_RESULT_UNKNOWN',retryable:false};
      return {status:'failed',summary:unavailable().summary,error:'FLOW_SCHEDULED_UNAVAILABLE',retryable:true};
    }
  }
  return {resolveFlowScheduledGmailConnection,executeFlowScheduledRun};
}
const production=createFlowScheduledExecutor();
export const {resolveFlowScheduledGmailConnection,executeFlowScheduledRun}=production;
