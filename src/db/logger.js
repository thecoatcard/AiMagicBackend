import { getDb } from './client.js';
import { observeLegacySuccessWriteFailure } from './legacyUsageCoverage.js';

// Legacy requests are an existing private accounting/analytics source, not
// diagnostic traces. Preserve only the fields its read contracts actually use.
const held=(row,key)=>{const d=row&&typeof row==='object'?Object.getOwnPropertyDescriptor(row,key):null;return d&&Object.hasOwn(d,'value')?d.value:undefined;};
const safeLabel=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v)&&!/(?:aim_live_|AIza[a-z0-9_-]{15,}|sk-[a-z0-9_-]{15,})/i.test(v)?v:undefined;
const count=v=>Number.isSafeInteger(v)&&v>=0?v:undefined;
const duration=v=>Number.isFinite(v)&&v>=0&&v<=86400000?v:undefined;
const pick=(out,key,value)=>{if(value!==undefined)out[key]=value;};
function usageFields(row){
 const out={};for(const k of ['promptTokenCount','candidatesTokenCount','totalTokenCount','cachedContentTokenCount','thoughtsTokenCount','toolUsePromptTokenCount'])pick(out,k,count(held(row,k)));
 return Object.keys(out).length?out:undefined;
}
function modelRouting(row){
 const out={},mode=held(row,'requested_mode');
 if(mode==='automatic'||mode==='explicit')out.requested_mode=mode;
 for(const k of ['requested_model','first_dispatched_model','last_dispatched_model']){const v=held(row,k);pick(out,k,v===null?null:safeLabel(v));}
 pick(out,'dispatches',count(held(row,'dispatches')));
 return Object.keys(out).length?out:undefined;
}
function accountingEntry(entry){
 const out={};
 pick(out,'request_id',safeLabel(held(entry,'request_id')));pick(out,'model',safeLabel(held(entry,'model')));
 const masked=held(entry,'api_key_masked');
 if(masked===null||masked==='****'||typeof masked==='string'&&/^[A-Za-z0-9_-]{4}\.[a-f0-9]{6}\.[A-Za-z0-9_-]{4}$/.test(masked))out.api_key_masked=masked;
 pick(out,'latency_ms',duration(held(entry,'latency_ms')));
 for(const k of ['retries','prompt_length'])pick(out,k,count(held(entry,k)));
 if(typeof held(entry,'latency_measured')==='boolean')out.latency_measured=held(entry,'latency_measured');
 const status=held(entry,'status');out.status=['success','error','cancelled','exhausted','deadline_exceeded','empty'].includes(status)?status:'unknown';
 const operation=held(entry,'operation');if(['generation','embedding'].includes(operation))out.operation=operation;
 const modality=held(entry,'requested_modality');if(['audio','text'].includes(modality))out.requested_modality=modality;
 const product=held(entry,'client_product');if(product==='coatcard')out.client_product=product;
 const email=held(entry,'user_email');
 if(typeof email==='string'&&email.length<=254&&/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email))out.user_email=email;
 pick(out,'usage_metadata',usageFields(held(entry,'usage_metadata')));
 pick(out,'model_routing',modelRouting(held(entry,'model_routing')));
 return out;
}
const ERROR_TYPES=new Set(['credential','timeout','other','parse_error','empty_response_retry','empty_response','malformed_response','429_EXHAUSTED','rate_limited','overloaded','unauthorized','forbidden','invalid_api_key','permission_denied']);
const DIAGNOSTIC_MODELS=new Set(['gemini-3.5-flash-lite','gemini-3.1-flash-lite-preview','gemini-3.1-flash-lite','gemini-2.5-flash-lite','gemini-3-flash-preview','gemini-2.5-flash','gemini-3-flash-live','gemini-3-flash-live-preview','gemini-3.5-live-translate-preview','gemini-2.5-flash-preview-native-audio-dialog','gemini-3.1-flash-tts-preview','gemma-4-31b-it','gemma-4-26b-a4b-it','gemini-2.5-flash-image','gemini-embedding-2']);
function diagnosticEntry(entry){
 const out={},type=held(entry,'type');
 out.type=ERROR_TYPES.has(type)||typeof type==='string'&&/^[45]\d{2}$/.test(type)?type:'other';
 const model=held(entry,'model');out.model=DIAGNOSTIC_MODELS.has(model)?model:'other';
 // Numeric usage evidence alone is not private provider response text.
 pick(out,'usage_metadata',usageFields(held(entry,'usage_metadata')));
 return out;
}

// Rate-limit error logging to once per 30s to avoid console flooding on MongoDB outage
let _lastLogErrorTime = 0;
const LOG_ERROR_INTERVAL_MS = 30_000;

function fireAndForget(promise, onFailure) {
  promise.catch((err) => {
    const now = Date.now();
    onFailure?.(now);
    if (now - _lastLogErrorTime > LOG_ERROR_INTERVAL_MS) {
      _lastLogErrorTime = now;
      console.error('[MongoDB] log write failed');
    }
  });
}

/**
 * Log a completed generation request.
 *
 * @param {object} entry
 * @param {string} entry.request_id
 * @param {'generation'|'embedding'} [entry.operation] Server-owned legacy operation tag.
 * @param {string} entry.model
 * @param {string} entry.api_key_masked
 * @param {number} entry.latency_ms
 * @param {'success'|'error'|'exhausted'} entry.status
 * @param {number} entry.retries
 * @param {number} entry.prompt_length
 * @param {object} [entry.usage_metadata]
 */
export function logRequest(entry) {
  const safe=accountingEntry(entry);
  // Pin completion before lazy connection/insert can cross a UTC bucket boundary.
  const completedAt = new Date();
  fireAndForget(
    getDb().then(db =>
      db.collection('requests').insertOne({
        ...safe,
        created_at: completedAt,
      })
    ),
    safe.status === 'success' ? observeLegacySuccessWriteFailure : undefined,
  );
}

/**
 * Log an error event (429, 503, timeout, etc.).
 *
 * @param {object} entry
 * @param {string} entry.type      e.g. '429', '503', 'timeout', 'other'
 * @param {string} entry.model
 * @param {string} entry.key_masked
 * @param {string} [entry.message]
 */
export function logError(entry) {
  const safe=diagnosticEntry(entry);
  fireAndForget(
    getDb().then(db =>
      db.collection('errors').insertOne({
        ...safe,
        timestamp: new Date(),
      })
    )
  );
}


