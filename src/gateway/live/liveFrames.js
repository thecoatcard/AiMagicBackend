import { AUDIO_IN_BYTES_PER_MS, AUDIO_OUT_BYTES_PER_MS } from './liveConstants.js';
import { systemInstructionFits } from '../requestContract.js';
import { isAndroidResultReason } from './androidResultReasons.js';

const NAME = /^[a-z][a-z0-9_-]{0,63}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const IMAGE_MIME = new Set(['image/jpeg', 'image/png']);
const MAX_TOKEN_CHARS = 8192;
const MAX_TEXT_CHARS = 32_768;
export const ATTACHMENT_FEATURE='file_attachment_v1';
const ATTACHMENT_TEXT_BYTES=16*1024, ATTACHMENT_IMAGE_BYTES=128*1024;
function safeAttachmentDimensions(mime,b){
  let w=0,h=0;
  if(mime==='image/png'&&b.length>=24&&b.readUInt32BE(8)===13&&b.subarray(12,16).toString('ascii')==='IHDR'){w=b.readUInt32BE(16);h=b.readUInt32BE(20);}
  else if(mime==='image/jpeg'){let i=2;const sof=new Set([192,193,194,195,197,198,199,201,202,203,205,206,207]);while(i+3<b.length){if(b[i++]!==255)break;while(b[i]===255)i++;const m=b[i++];if(m===218||m===217)break;if(m===1||m>=208&&m<=215)continue;const n=b[i]*256+b[i+1];if(n<2||i+n>b.length)break;if(sof.has(m)&&n>=8){h=b[i+3]*256+b[i+4];w=b[i+5]*256+b[i+6];break;}i+=n;}}
  return w>0&&h>0&&w<=8192&&h<=8192&&w*h<=16*1024*1024;
}
function attachment(frame){
  if(!exactKeys(frame,['type','id','mime','data'])||!ID.test(frame.id??'')||!['text/plain',...IMAGE_MIME].includes(frame.mime)||typeof frame.data!=='string'||!frame.data.length||frame.data.length%4!==0||!BASE64.test(frame.data)||frame.data.length>Math.ceil(ATTACHMENT_IMAGE_BYTES/3)*4)return null;
  const bytes=Buffer.from(frame.data,'base64');
  if(bytes.toString('base64')!==frame.data||!bytes.length)return null;
  if(frame.mime==='text/plain'){if(bytes.length>ATTACHMENT_TEXT_BYTES)return null;try{const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);if(!text.trim()||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text))return null;}catch{return null;}}
  else if(bytes.length>ATTACHMENT_IMAGE_BYTES)return null;
  else if(frame.mime==='image/png'&&!bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return null;
  else if(frame.mime==='image/jpeg'&&(bytes.length<5||!bytes.subarray(0,3).equals(Buffer.from([255,216,255]))||!bytes.subarray(-2).equals(Buffer.from([255,217]))))return null;
  if(frame.mime!=='text/plain'&&!safeAttachmentDimensions(frame.mime,bytes))return null;
  return {type:'attachment',id:frame.id,mime:frame.mime,data:frame.data};
}
const NATIVE_FLOW_TOOLS = new Set(['composio_search','composio_propose_action','web_search','control_start','flow_workflow','android_workflow']);
const FLOW_WORKFLOW_STATUSES = new Set(['started','completed','failed','cancelled','denied','not_run','requires_review','busy','unavailable']);
const NATIVE_ARGS_BYTES = 8 * 1024;
const NATIVE_RESULT_BYTES = 32 * 1024;
function nativeArgsValid(name, args) {
  if (!NATIVE_FLOW_TOOLS.has(name)) return true;
  if (Buffer.byteLength(JSON.stringify(args),'utf8') > NATIVE_ARGS_BYTES) return false;
  const text = (v,max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
  // The model supplies no authority-bearing arguments. The desktop independently
  // resolves the current finalized speech and existing owner-scoped context.
  if (name === 'flow_workflow' || name === 'android_workflow') return exactKeys(args,[]);
  if (name === 'composio_search') return exactKeys(args,['query']) && text(args.query,200) && args.query.trim().length >= 2;
  if (name === 'web_search') return exactKeys(args,['query']) && text(args.query,300);
  if (name === 'control_start') return exactKeys(args,['mode','goal']) && ['browser','desktop'].includes(args.mode) && text(args.goal,1000);
  return exactKeys(args,['tool','arguments','summary']) && typeof args.tool === 'string' &&
    /^[A-Z][A-Z0-9_]{1,119}$/.test(args.tool) && !args.tool.startsWith('COMPOSIO_') && isPlain(args.arguments) &&
    (args.summary === undefined || typeof args.summary === 'string' && args.summary.length <= 200);
}

const isPlain = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));

function exactKeys(frame, allowed) {
  return Object.keys(frame).every(key => allowed.includes(key));
}

function image(value, maxChars) {
  return isPlain(value) && exactKeys(value, ['mime', 'data']) && IMAGE_MIME.has(value.mime) &&
    typeof value.data === 'string' && value.data.length > 0 && value.data.length <= maxChars &&
    BASE64.test(value.data);
}

/**
 * Validates one client JSON control frame. Returns { ok: true, frame } with a
 * rebuilt frame (only known fields), or { ok: false, code } where code is
 * INVALID_FRAME or FRAME_TOO_LARGE. Ordering rules live in the session.
 */
export function parseClientControlFrame(text, { maxMessageBytes, maxCleanupSystemBytes, allowAndroidToolResultReason = false }) {
  if (Buffer.byteLength(text) > maxMessageBytes) return { ok: false, code: 'FRAME_TOO_LARGE' };
  let frame;
  try { frame = JSON.parse(text); } catch { return { ok: false, code: 'INVALID_FRAME' }; }
  if (!isPlain(frame) || typeof frame.type !== 'string') return { ok: false, code: 'INVALID_FRAME' };
  const bad = { ok: false, code: 'INVALID_FRAME' };
  switch (frame.type) {
    case 'hello':
      if (!exactKeys(frame, ['type', 'session_id', 'installation_id']) ||
          !ID.test(frame.session_id ?? '') || !ID.test(frame.installation_id ?? '')) return bad;
      return { ok: true, frame: { type: 'hello', session_id: frame.session_id, installation_id: frame.installation_id } };
    case 'close':
      return exactKeys(frame, ['type']) ? { ok: true, frame: { type: frame.type } } : bad;
    case 'audio_end': {
      // The client may ask the gateway to clean the final transcript. The instruction is its own prompt text.
      if (!exactKeys(frame, ['type', 'cleanup'])) return bad;
      if (frame.cleanup === undefined) return { ok: true, frame: { type: 'audio_end' } };
      const spec = frame.cleanup;
      if (!isPlain(spec) || !exactKeys(spec, ['system']) || typeof spec.system !== 'string' ||
          spec.system.trim().length === 0) return bad;
      // Optional cleanup may be unavailable without invalidating the end of speech.
      const cleanup = systemInstructionFits(spec.system, maxCleanupSystemBytes)
        ? { system: spec.system } : { tooLarge: true };
      return { ok: true, frame: { type: 'audio_end', cleanup } };
    }
    case 'ping':
      if (!exactKeys(frame, ['type', 'id']) || (frame.id !== undefined && !ID.test(frame.id))) return bad;
      return { ok: true, frame: { type: 'ping', ...(frame.id && { id: frame.id }) } };
    case 'video':
      if (!exactKeys(frame, ['type', 'mime', 'data']) || !image({ mime: frame.mime, data: frame.data }, maxMessageBytes)) return bad;
      return { ok: true, frame: { type: 'video', mime: frame.mime, data: frame.data } };
    case 'text':
      if (!exactKeys(frame, ['type', 'text', 'image']) || typeof frame.text !== 'string' ||
          frame.text.trim().length === 0 || frame.text.length > MAX_TEXT_CHARS ||
          (frame.image !== undefined && !image(frame.image, maxMessageBytes))) return bad;
      return { ok: true, frame: { type: 'text', text: frame.text, ...(frame.image && { image: { mime: frame.image.mime, data: frame.image.data } }) } };
    case 'attachment': { const value=attachment(frame); return value?{ok:true,frame:value}:bad; }
    case 'tool_result':
      if (!exactKeys(frame, ['type', 'call_id', 'name', 'response']) || !ID.test(frame.call_id ?? '') ||
          !NAME.test(frame.name ?? '') || !isPlain(frame.response)) return bad;
      if (NATIVE_FLOW_TOOLS.has(frame.name) && Buffer.byteLength(JSON.stringify(frame.response),'utf8') > NATIVE_RESULT_BYTES) return { ok:false, code:'FRAME_TOO_LARGE' };
      // Do not return document bytes or private connected-app data to Live;
      // the typed workflow renders those receipts in the authenticated desktop.
      if (['flow_workflow','android_workflow'].includes(frame.name)) {
        const allowReason = frame.name === 'android_workflow' && allowAndroidToolResultReason === true;
        if (!exactKeys(frame.response, allowReason ? ['status','reason'] : ['status']) ||
            !FLOW_WORKFLOW_STATUSES.has(frame.response.status) ||
            (Object.hasOwn(frame.response,'reason') && (!allowReason || !isAndroidResultReason(frame.response.reason)))) return bad;
        return { ok:true, frame:{type:'tool_result', call_id:frame.call_id, name:frame.name,
          response:{status:frame.response.status,...(Object.hasOwn(frame.response,'reason') && {reason:frame.response.reason})}} };
      }
      return { ok: true, frame: { type: 'tool_result', call_id: frame.call_id, name: frame.name, response: frame.response } };
    case 'reauth':
      if (!exactKeys(frame, ['type', 'access_token']) || typeof frame.access_token !== 'string' ||
          frame.access_token.length < 1 || frame.access_token.length > MAX_TOKEN_CHARS) return bad;
      return { ok: true, frame: { type: 'reauth', access_token: frame.access_token } };
    default:
      return bad;
  }
}

/**
 * Rebuilds an upstream frame as a client-safe frame, or returns null. Only the
 * fields named here can reach a client, so raw provider payloads, URLs and
 * error text never pass through.
 */
export function toClientFrame(frame, { maxMessageBytes, toolNames, allowVoiceActivity=false, allowAndroidWorkflowArgs=false }) {
  if (!isPlain(frame)) return null;
  switch (frame.type) {
    case 'audio':
      return Buffer.isBuffer(frame.data) && frame.data.length > 0 && frame.data.length % 2 === 0 ? { binary: frame.data } : null;
    case 'transcript':
      if (!['input', 'output'].includes(frame.role) || typeof frame.text !== 'string' || frame.text.length > MAX_TEXT_CHARS) return null;
      return { json: { type: 'transcript', role: frame.role, text: frame.text, final: frame.final === true,
        ...(frame.role === 'input' && frame.final === true && frame.finished === true && { finished: true }),
        ...(allowVoiceActivity&&frame.role==='input'&&frame.final===true&&Number.isSafeInteger(frame.start_ms)&&Number.isSafeInteger(frame.end_ms)&&frame.start_ms>=0&&frame.end_ms>=frame.start_ms&&frame.end_ms<=900000?{start_ms:frame.start_ms,end_ms:frame.end_ms}:{}) } };
    case 'voice_activity':
      return allowVoiceActivity&&['start','end'].includes(frame.phase)&&Number.isSafeInteger(frame.offset_ms)&&frame.offset_ms>=0&&frame.offset_ms<=900000?{json:{type:'voice_activity',phase:frame.phase,offset_ms:frame.offset_ms}}:null;
    case 'text':
      return typeof frame.text === 'string' && frame.text.length <= MAX_TEXT_CHARS
        ? { json: { type: 'text', text: frame.text } } : null;
    case 'tool_call': {
      if (!ID.test(frame.call_id ?? '') || !NAME.test(frame.name ?? '')) return null;
      const androidZeroArg = allowAndroidWorkflowArgs === true && frame.name === 'android_workflow' && toolNames.has(frame.name);
      if (!androidZeroArg && !isPlain(frame.args)) return null;
      if (!toolNames.has(frame.name)) return { denied: 'TOOL_NOT_ALLOWED', callId: frame.call_id, name: frame.name };
      // Gemini occasionally omits args (or uses null) for parameterless
      // functions. Normalize only the negotiated Android no-argument tool.
      const args = androidZeroArg && frame.args == null ? {} : frame.args;
      if (!isPlain(args) || !nativeArgsValid(frame.name,args)) return { denied:'TOOL_INVALID_ARGS', callId:frame.call_id, name:frame.name };
      const json = { type: 'tool_call', call_id: frame.call_id, name: frame.name, args };
      return Buffer.byteLength(JSON.stringify(json)) <= maxMessageBytes ? { json } : null;
    }
    case 'tool_cancel':
      return Array.isArray(frame.call_ids) && frame.call_ids.length <= 32 && frame.call_ids.every(id => ID.test(id ?? ''))
        ? { json: { type: 'tool_cancel', call_ids: [...frame.call_ids] } } : null;
    case 'turn_complete':
    case 'interrupted':
      return { json: { type: frame.type } };
    default:
      return null;
  }
}

/** Provider-reported usage, if the upstream supplied it. Counters only. */
export function providerUsageFrom(frame) {
  if (frame?.type !== 'usage' || !isPlain(frame.counters)) return null;
  const counters = {};
  for (const name of ['inputTokens', 'outputTokens', 'totalTokens']) {
    if (Number.isSafeInteger(frame.counters[name]) && frame.counters[name] >= 0) counters[name] = frame.counters[name];
  }
  return Object.keys(counters).length > 0 ? counters : null;
}

/**
 * Usage for checkpoints and the final event. Byte counts are measured at the
 * relay. They are labeled estimated because the provider bills its own way.
 * Provider counters are labeled observed. No data at all gives null, never
 * a fabricated zero.
 */
export function buildUsage({ inBytes, outBytes, provider }) {
  if (inBytes === 0 && outBytes === 0 && !provider) return null;
  return {
    source: provider ? 'observed' : 'estimated',
    ...provider,
    audioInputBytes: inBytes,
    audioOutputBytes: outBytes,
    audioInputDurationMs: Math.floor(inBytes / AUDIO_IN_BYTES_PER_MS),
    audioOutputDurationMs: Math.floor(outBytes / AUDIO_OUT_BYTES_PER_MS),
  };
}
