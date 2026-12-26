import { createHash, createHmac } from 'node:crypto';
import Ajv2020 from 'ajv/dist/2020.js';
import { exactComposioSchema } from '../routes/composioDiscovery.js';

export const POLICY_REVISION = 'composio-action-policy-v1';
export const MAX_ARGS_BYTES = 8000;
const versionPattern = /^[A-Za-z0-9._:-]{1,80}$/;
const plain = x => x !== null && typeof x === 'object' && [null, Object.prototype].includes(Object.getPrototypeOf(x));
const forbidden = new Set(['__proto__','prototype','constructor']);

export function canonicalActionJSON(value) {
  let nodes = 0;
  const visit = (node, depth) => {
    if (++nodes > 1000 || depth > 18) throw new Error('ACTION_INPUT_INVALID');
    if (node === null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number' && Number.isFinite(node)) return JSON.stringify(node);
    if (Array.isArray(node)) {
      if (node.length > 120 || Object.keys(node).length !== node.length) throw new Error('ACTION_INPUT_INVALID');
      return '[' + Array.from(node, x => visit(x, depth + 1)).join(',') + ']';
    }
    if (!plain(node)) throw new Error('ACTION_INPUT_INVALID');
    return '{' + Object.keys(node).sort().map(key => {
      if (forbidden.has(key)) throw new Error('ACTION_INPUT_INVALID');
      return JSON.stringify(key) + ':' + visit(node[key], depth + 1);
    }).join(',') + '}';
  };
  return visit(value, 0);
}
export const actionHash = value => createHash('sha256').update(canonicalActionJSON(value)).digest('hex');
export function actionMac(key, purpose, value) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('ACTION_SECURITY_UNAVAILABLE');
  return createHmac('sha256', key).update(canonicalActionJSON([purpose, value])).digest('hex');
}

const fields = ['recipient_email','extra_recipients','cc','bcc','body','subject','is_html','user_id','attachment'];
const mutations = Object.freeze({
  GMAIL_CREATE_EMAIL_DRAFT: { toolkit:'gmail', risk:'reviewed-mutation', fields:new Set([...fields,'timezone','thread_id']) },
  GMAIL_SEND_EMAIL: { toolkit:'gmail', risk:'critical-transmission', fields:new Set([...fields,'include_signature','from_email']) },
});
// No generic fallback: additional capabilities need an exact reviewed contract.
export function knownMutation(tool) {
  return Object.hasOwn(mutations, tool) ? mutations[tool].risk : null;
}

function schemaHasUnsafePattern(node) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(schemaHasUnsafePattern);
  // Provider-controlled regex validation is not evaluated in the broker.
  return Object.hasOwn(node,'pattern') || Object.hasOwn(node,'patternProperties') ||
    Object.values(node).some(schemaHasUnsafePattern);
}
const compiledSchemas=new Map();
function compiledValidator(schema) {
  const digest=actionHash(schema);
  if(compiledSchemas.has(digest))return compiledSchemas.get(digest);
  const ajv=new Ajv2020({strictSchema:true,strictTypes:false,strictTuples:false,validateFormats:false,
    allErrors:false,coerceTypes:false,useDefaults:false,removeAdditional:false});
  const validator=ajv.compile(schema);
  if(compiledSchemas.size>=128)compiledSchemas.delete(compiledSchemas.keys().next().value);
  compiledSchemas.set(digest,validator);
  return validator;
}
function validScalar(value) {
  return value === null || typeof value === 'string' || typeof value === 'boolean' ||
    Array.isArray(value) && value.length <= 50 && value.every(x => typeof x === 'string');
}


// Raw provider defaults are effect-relevant information even though the
// discovery sanitizer strips annotations. Only explicitly harmless defaults
// may be materialized; provider-suggested content is never appended.
function effectiveMutationArgs(rawSchema,args) {
  const props=rawSchema?.properties;
  if(!plain(props))throw new Error('ACTION_SCHEMA_UNAVAILABLE');
  const effective={...args};
  const declaredDefaults={};
  const safeDefault=(key,value)=>{
    if(key==='user_id')return value==='me';
    if(key==='is_html'||key==='include_signature')return value===false;
    if(key==='attachment'||key==='from_email')return value===null;
    if(['extra_recipients','cc','bcc'].includes(key))return Array.isArray(value)&&value.length===0;
    return false;
  };
  let nodes=0;
  function scan(value,path=[],depth=0){
    if(++nodes>1000||depth>18)throw new Error('ACTION_SCHEMA_UNAVAILABLE');
    if(Array.isArray(value)){for(let i=0;i<value.length;i++)scan(value[i],[...path,String(i)],depth+1);return;}
    if(!plain(value))return;
    for(const [key,child] of Object.entries(value)){
      if(key==='default'){
        if(path.length!==2||path[0]!=='properties'||!safeDefault(path[1],child))throw new Error('ACTION_SCHEMA_UNAVAILABLE');
        declaredDefaults[path[1]]=child;
      }else if(!['description','title','examples','example','$comment'].includes(key)){
        scan(child,[...path,key],depth+1);
      }
    }
  }
  scan(rawSchema);
  for(const [key,value] of Object.entries(declaredDefaults))if(!Object.hasOwn(effective,key))effective[key]=value;
  // These harmless values are explicit before preview and review, even when
  // the provider schema omits a default annotation. Validate them normally.
  for(const [key,value] of Object.entries({user_id:'me',is_html:false,include_signature:false}))
    if(Object.hasOwn(props,key)&&!Object.hasOwn(effective,key))effective[key]=value;
  return {effective,declaredDefaults};
}

export function canonicalMutation({ tool, metadata, args, pinnedVersion, macKey }) {
  const spec = Object.hasOwn(mutations,tool) && mutations[tool];
  if (!spec || metadata?.slug !== tool || metadata?.toolkit?.slug !== spec.toolkit ||
      !versionPattern.test(metadata?.version ?? '') || metadata.version.toLowerCase() === 'latest' ||
      pinnedVersion !== metadata.version || !plain(args)) throw new Error('ACTION_POLICY_UNSUPPORTED');
  const tags = Array.isArray(metadata.tags) ? metadata.tags : [];
  if (tags.includes('readOnlyHint')) throw new Error('ACTION_POLICY_UNSUPPORTED');
  const {effective,declaredDefaults}=effectiveMutationArgs(metadata.inputParameters,args);
  args=effective;
  const json = canonicalActionJSON(args);
  if (Buffer.byteLength(json) > MAX_ARGS_BYTES) throw new Error('ACTION_INPUT_INVALID');
  for (const [name,value] of Object.entries(args)) {
    if (!spec.fields.has(name) || !validScalar(value) ||
        ((name==='attachment'||name==='from_email') && value!==null) ||
        (name==='user_id' && value!=='me') || (name==='include_signature' && value!==false)) throw new Error('ACTION_INPUT_INVALID');
  }
  const schema = exactComposioSchema(tool, metadata);
  if (schema.schemaStatus !== 'available' || schemaHasUnsafePattern(schema.inputSchema)) throw new Error('ACTION_SCHEMA_UNAVAILABLE');
  try {
    if (!compiledValidator(schema.inputSchema)(args)) throw new Error('ACTION_INPUT_INVALID');
  } catch { throw new Error('ACTION_INPUT_INVALID'); }
  const argsDigest = actionMac(macKey,'exact-args-v1',args);
  return Object.freeze({
    toolkit:spec.toolkit, tool, risk:spec.risk, version:metadata.version,
    policyRevision:POLICY_REVISION, schemaDigest:actionHash([schema.inputSchema,declaredDefaults]), argsDigest,
    // Preserve the exact object shown at review and sent to the provider.
    args:JSON.parse(json),
  });
}

export function mutationFenceKeys(macKey, principal, provider, policy) {
  const args=policy.args;
  const scope=[principal.accountId,provider.owner,provider.toolkit,provider.accountId];
  const exact=actionMac(macKey,'exact-fence-v1',[scope,policy.tool,policy.argsDigest]);
  const aliases = v => (Array.isArray(v)?v:[v]).filter(x=>typeof x==='string').flatMap(x=>x.split(',')).map(x=>x.trim().toLowerCase()).filter(Boolean).sort();
  // Deny-only conservative secondary key; never mutates the reviewed payload.
  const to=[...new Set([...aliases(args.recipient_email),...aliases(args.extra_recipients)])].sort();
  // A reconnect may mint a new provider account ID for the same mailbox.
  // The account-scoped secondary lock intentionally denies repeated equivalent
  // content while uncertain even if the provider target ID has changed.
  const semantic=actionMac(macKey,'semantic-fence-v2',[[principal.accountId,provider.toolkit],policy.tool,
    to,[...new Set(aliases(args.cc))],[...new Set(aliases(args.bcc))],
    String(args.subject??'').trim().normalize('NFC'),String(args.body??'').replace(/\r\n/g,'\n').normalize('NFC')]);
  return [exact,semantic];
}


// Explicit server-reviewed read catalogue. Tool tags alone never grant access.
// The route still verifies owner, personal connection, bearer and read markers.
// Google Calendar's official toolkit offers these three bounded semantic
// reads. No event modification, sharing, watches, batch or proxy action.
export const GOOGLE_CALENDAR_READ_TOOLS=Object.freeze([
  'GOOGLECALENDAR_LIST_CALENDARS','GOOGLECALENDAR_EVENTS_LIST','GOOGLECALENDAR_EVENTS_GET',
]);
const reads=new Set([
  ...GOOGLE_CALENDAR_READ_TOOLS,
  'GMAIL_FETCH_EMAILS','GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID','GMAIL_FETCH_MESSAGE_BY_THREAD_ID',
  'GMAIL_FETCH_THREAD_BY_THREAD_ID','GMAIL_GET_MESSAGE','GMAIL_GET_EMAIL','GMAIL_GET_THREAD',
  'NOTION_SEARCH','NOTION_SEARCH_NOTION_PAGE','NOTION_RETRIEVE_PAGE','NOTION_GET_PAGE','NOTION_GET_PAGE_MARKDOWN',
  'NOTION_FETCH_BLOCK_CONTENTS','NOTION_LIST_BLOCK_CHILDREN','NOTION_FETCH_BLOCK_METADATA','NOTION_GET_BLOCK',
  'GITHUB_GET_REPOSITORY_CONTENT','GITHUB_GET_REPOSITORY','GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER',
  'GOOGLESHEETS_SEARCH_SPREADSHEETS','GOOGLESHEETS_GET_SHEET_NAMES','GOOGLESHEETS_VALUES_GET',
  'GOOGLEDRIVE_FIND_FILE','GOOGLEDRIVE_LIST_FILES','GOOGLEDRIVE_GET_FILE_METADATA',
]);
const conflictTags=new Set(['createHint','updateHint','destructiveHint','writeHint','writeOnlyHint']);
export function knownRead(tool) {return reads.has(tool);}
export function verifiedReadContract({tool,metadata}) {
  if(!knownRead(tool)||metadata?.slug!==tool||metadata?.toolkit?.slug!==tool.split('_')[0].toLowerCase())return null;
  const tags=Array.isArray(metadata.tags)?metadata.tags:[];
  if(!tags.includes('readOnlyHint')||tags.some(x=>conflictTags.has(x)))return null;
  const schema=exactComposioSchema(tool,metadata);
  if(schema.schemaStatus!=='available'||schemaHasUnsafePattern(schema.inputSchema))return null;
  if(GOOGLE_CALENDAR_READ_TOOLS.includes(tool)){
    if(typeof metadata.version!=='string'||!/^\d{8}_\d{2}$/.test(metadata.version)||metadata.isDeprecated===true||metadata.isNoAuth===true)return null;
    try{compiledValidator(schema.inputSchema);}catch{return null;}
  }
  return schema;
}
export function verifiedLegacyRead({tool,metadata,args}) {
  const schema=verifiedReadContract({tool,metadata});
  if(!schema||!plain(args))return false;
  try {
    if(Buffer.byteLength(canonicalActionJSON(args))>MAX_ARGS_BYTES)return false;
    const props=schema.inputSchema.properties;
    if(!plain(props)||Object.keys(args).some(k=>!Object.hasOwn(props,k)))return false;
    const walk=(v,depth=0)=>{
      if(Array.isArray(v))return v.length<=100&&v.every(x=>walk(x,depth+1));
      if(plain(v))return Object.entries(v).every(([name,item])=>{
        const key=name.replace(/[_-]/g,'').toLowerCase();
        if(['connectedaccountid','connectedaccount','composioaccountid','composioaccount','sessionid','authconfig','authconfigid'].includes(key))return false;
        if(key==='userid'&&!(depth===0&&tool.startsWith('GMAIL_')&&name==='user_id'&&item==='me'))return false;
        if(['maxresults','pagesize','limit'].includes(key)&&(!Number.isInteger(item)||item<1||item>100))return false;
        return walk(item,depth+1);
      });
      return typeof v!=='string'||v.length<=MAX_ARGS_BYTES;
    };
    if(!walk(args))return false;
    return !!compiledValidator(schema.inputSchema)(args);
  } catch {return false;}
}
