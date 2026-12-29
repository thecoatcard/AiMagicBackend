import { describe, expect, it } from 'vitest';
import { buildUsage, parseClientControlFrame, providerUsageFrom, toClientFrame } from '../../../src/gateway/live/liveFrames.js';
import { normalizeLiveLimits, PLACEHOLDER_LIVE_LIMITS } from '../../../src/gateway/live/liveConstants.js';
import { normalizeGatewayUsage } from '../../../src/db/gatewayUsageEvents.js';

const limits = { maxMessageBytes: 4096 };
const parse = frame => parseClientControlFrame(typeof frame === 'string' ? frame : JSON.stringify(frame), limits);

describe('audio_end cleanup request', () => {
  it('accepts a cleanup instruction and keeps only that field', () => {
    expect(parse({ type: 'audio_end', cleanup: { system: 'Fix punctuation.' } }))
      .toEqual({ ok: true, frame: { type: 'audio_end', cleanup: { system: 'Fix punctuation.' } } });
  });

  it('uses the same UTF-8 limit for localized prompts while preserving end of speech', () => {
    const maxCleanupSystemBytes = 8_192;
    const options = { maxCleanupSystemBytes, maxMessageBytes: 20_000 };
    const system = '\u00e9'.repeat(4_096);
    const parseEnd = text => parseClientControlFrame(JSON.stringify({ type: 'audio_end', cleanup: { system: text } }), options);
    expect(parseEnd(system)).toEqual({ ok: true, frame: { type: 'audio_end', cleanup: { system } } });
    expect(parseEnd(system + 'x')).toEqual({ ok: true, frame: { type: 'audio_end', cleanup: { tooLarge: true } } });
  });

  it('rejects malformed cleanup or a frame exceeding the transport size limit', () => {
    for (const cleanup of [{ system: '  ' }, { system: 'x'.repeat(16_385) }, { system: 'ok', extra: 1 }, 'text', null, { system: 7 }]) {
      expect(parse(JSON.stringify({ type: 'audio_end', cleanup })).ok).toBe(false);
    }
  });
});

describe('client control frames', () => {
  it('accepts every allowed frame type and rebuilds it from known fields', () => {
    const good = [
      { type: 'hello', session_id: 's-1', installation_id: 'i-1' },
      { type: 'audio_end' },
      { type: 'close' },
      { type: 'ping', id: 'p1' },
      { type: 'video', mime: 'image/jpeg', data: 'QUJD' },
      { type: 'text', text: 'hello' },
      { type: 'text', text: 'look', image: { mime: 'image/png', data: 'QUJD' } },
      { type: 'tool_result', call_id: 'c1', name: 'report_question', response: { ok: true } },
      { type: 'reauth', access_token: 'abc.def.ghi' },
    ];
    for (const frame of good) expect(parse(frame)).toEqual({ ok: true, frame });
  });

  it('rejects unknown types, extra fields and wrong shapes', () => {
    const bad = [
      '{', 'null', '[]', '"x"', { type: 7 }, { type: 'unknown' }, { type: 'close', extra: 1 },
      { type: 'hello', session_id: 's' }, { type: 'text', text: '   ' }, { type: 'text', text: 'x', config: {} },
      { type: 'video', mime: 'video/mp4', data: 'QUJD' }, { type: 'video', mime: 'image/jpeg', data: 'not base64!' },
      { type: 'tool_result', call_id: 'c1', name: 'Bad Name', response: {} },
      { type: 'tool_result', call_id: 'c1', name: 'ok', response: [] },
      { type: 'reauth', access_token: '' }, { type: 'ping', id: '../x' },
    ];
    for (const frame of bad) expect(parse(frame)).toEqual({ ok: false, code: 'INVALID_FRAME' });
  });

  it('flags oversized messages before parsing', () => {
    expect(parse(JSON.stringify({ type: 'text', text: 'a'.repeat(5000) }))).toEqual({ ok: false, code: 'FRAME_TOO_LARGE' });
  });

  it('never throws on random input', () => {
    const pieces = ['{', '}', '"type"', ':', '"hello"', 'null', '[', ']', ',', '"text"', '\u0000', '9e999', '"__proto__"'];
    for (let i = 0; i < 2000; i++) {
      const text = Array.from({ length: 1 + (i % 12) }, (_, j) => pieces[(i * 7 + j * 13) % pieces.length]).join('');
      expect(() => parse(text)).not.toThrow();
    }
    expect(parse('{"type":"hello","__proto__":{"x":1},"session_id":"a","installation_id":"b"}').ok).toBe(false);
  });
});

describe('upstream to client frames', () => {
  const ctx = { maxMessageBytes: 4096, toolNames: new Set(['report_question']) };

  it('passes only known fields and drops raw provider data', () => {
    const out = toClientFrame({ type: 'transcript', role: 'output', text: 'hi', final: true, raw: { key: 'AIza', url: 'https://x' }, serverContent: {} }, ctx);
    expect(out).toEqual({ json: { type: 'transcript', role: 'output', text: 'hi', final: true } });
    expect(toClientFrame({ type: 'setupComplete', url: 'wss://generativelanguage.googleapis.com' }, ctx)).toBeNull();
    expect(toClientFrame('raw string', ctx)).toBeNull();
  });

  it('enforces the named tool allowlist', () => {
    expect(toClientFrame({ type: 'tool_call', call_id: 'c1', name: 'report_question', args: { q: 1 } }, ctx).json.name).toBe('report_question');
    expect(toClientFrame({ type: 'tool_call', call_id: 'c1', name: 'delete_all', args: {} }, ctx)).toEqual({ denied: 'TOOL_NOT_ALLOWED', callId: 'c1', name: 'delete_all' });
  });

  it('forwards audio as binary and ignores empty audio', () => {
    expect(toClientFrame({ type: 'audio', data: Buffer.from([1, 2]) }, ctx)).toEqual({ binary: Buffer.from([1, 2]) });
    expect(toClientFrame({ type: 'audio', data: Buffer.alloc(0) }, ctx)).toBeNull();
  });
});

describe('usage', () => {
  it('is null when nothing flowed, never a fabricated zero', () => {
    expect(buildUsage({ inBytes: 0, outBytes: 0, provider: null })).toBeNull();
  });

  it('labels relay-measured bytes as estimated and provider counters as observed', () => {
    const estimated = buildUsage({ inBytes: 3200, outBytes: 4800, provider: null });
    expect(estimated).toMatchObject({ source: 'estimated', audioInputBytes: 3200, audioInputDurationMs: 100, audioOutputDurationMs: 100 });
    const observed = buildUsage({ inBytes: 64, outBytes: 0, provider: { inputTokens: 5, outputTokens: 7 } });
    expect(observed).toMatchObject({ source: 'observed', inputTokens: 5, outputTokens: 7 });
    expect(() => normalizeGatewayUsage(estimated)).not.toThrow();
    expect(() => normalizeGatewayUsage(observed)).not.toThrow();
  });

  it('reads only counters from a provider usage frame', () => {
    expect(providerUsageFrom({ type: 'usage', counters: { inputTokens: 3, junk: 1, outputTokens: -1 } })).toEqual({ inputTokens: 3 });
    expect(providerUsageFrom({ type: 'usage', counters: {} })).toBeNull();
    expect(providerUsageFrom({ type: 'text' })).toBeNull();
  });
});

describe('limits', () => {
  it('requires every limit and never invents defaults', () => {
    expect(normalizeLiveLimits(PLACEHOLDER_LIVE_LIMITS).maxSessionMs).toBe(PLACEHOLDER_LIVE_LIMITS.maxSessionMs);
    expect(() => normalizeLiveLimits({})).toThrow(TypeError);
    expect(() => normalizeLiveLimits({ ...PLACEHOLDER_LIVE_LIMITS, heartbeatMs: 0 })).toThrow(/heartbeatMs/);
    expect(() => normalizeLiveLimits({ ...PLACEHOLDER_LIVE_LIMITS, maxMessageBytes: 2 * 1024 * 1024 })).toThrow(/ceiling/);
  });
});


it('validates canonical bounded Live attachment payloads, never paths or unsupported MIME',()=>{
 const file={type:'attachment',id:'file-1',mime:'text/plain',data:Buffer.from('Fixture text').toString('base64')};
 expect(parse(file)).toEqual({ok:true,frame:file});
 for(const bad of [{...file,path:'private'}, {...file,mime:'application/pdf'}, {...file,data:'AA=='},{...file,data:'A==='},{...file,mime:'image/png',data:'QUJD'}])expect(parse(bad).ok).toBe(false);
 const oversized={...file,data:Buffer.alloc(16385,65).toString('base64')};
 expect(parseClientControlFrame(JSON.stringify(oversized),{maxMessageBytes:262144}).ok).toBe(false);
});

it('rejects compressed images with excessive declared pixel dimensions before forwarding',()=>{const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGxkAAAAASUVORK5CYII=','base64');const f={type:'attachment',id:'png',mime:'image/png',data:png.toString('base64')};expect(parse(f).ok).toBe(true);png.writeUInt32BE(100000,16);expect(parse({...f,data:png.toString('base64')}).ok).toBe(false);});


describe('exclusive Flow workflow protocol', () => {
  const ctx = { maxMessageBytes: 262144, toolNames: new Set(['flow_workflow']) };
  const call = {type:'tool_call', call_id:'wf',name:'flow_workflow',args:{}};
  const result = {type:'tool_result',call_id:'wf',name:'flow_workflow'};
  it('relays only zero-argument signals, never model-authored scope or authority', () => {
    expect(toClientFrame(call,ctx)).toEqual({json:call});
    for (const args of [{request:'delete'}, {approved:true}, {destination:'fixture'}, {args:{}}, {status:'started'}]) {
      expect(toClientFrame({...call,args},ctx)).toEqual({denied:'TOOL_INVALID_ARGS',callId:'wf',name:'flow_workflow'});
    }
    expect(toClientFrame(call,{...ctx,toolNames:new Set(['flow_delegate'])})).toEqual({denied:'TOOL_NOT_ALLOWED',callId:'wf',name:'flow_workflow'});
  });
  it('accepts only the defined status object and refuses private output/unknown status', () => {
    for (const status of ['started','completed','failed','cancelled','denied','not_run','requires_review','busy','unavailable']) {
      const frame={...result,response:{status}};
      expect(parse(frame)).toEqual({ok:true,frame});
    }
    for (const response of [{},{status:'success'},{status:1},{status:'started',result:'private'}, {status:'completed',file:'private'}, {status:'completed',approved:true}]) {
      expect(parse({...result,response})).toEqual({ok:false,code:'INVALID_FRAME'});
    }
  });
});


describe('negotiated Android no-argument diagnostic contract',()=>{
  const call={type:'tool_call',call_id:'android-fixture',name:'android_workflow'};
  const ctx={maxMessageBytes:4096,toolNames:new Set(['android_workflow']),allowAndroidWorkflowArgs:true};
  it('normalizes missing and null arguments for only the negotiated Android function',()=>{
    for(const args of [undefined,null,{}]) expect(toClientFrame({...call,args},ctx)).toEqual({json:{...call,args:{}}});
    expect(toClientFrame(call,ctx)).toEqual({json:{...call,args:{}}});
    for(const args of [[],0,'',false,{recipient:'fixture'}, {approved:true}, {args:null}])
      expect(toClientFrame({...call,args},ctx)).toEqual({denied:'TOOL_INVALID_ARGS',callId:call.call_id,name:call.name});
    expect(toClientFrame(call,{...ctx,allowAndroidWorkflowArgs:false})).toBeNull();
    expect(toClientFrame(call,{...ctx,toolNames:new Set(['flow_workflow'])})).toBeNull();
    expect(toClientFrame({...call,name:'flow_workflow',args:null},{...ctx,toolNames:new Set(['flow_workflow'])})).toBeNull();
  });
  it('preserves status-only compatibility and admits only negotiated fixed reason enums',()=>{
    const result={type:'tool_result',call_id:call.call_id,name:call.name};
    const options={...limits,allowAndroidToolResultReason:true};
    const withReason={...result,response:{status:'not_run',reason:'target_not_visible'}};
    expect(parseClientControlFrame(JSON.stringify(withReason),options)).toEqual({ok:true,frame:withReason});
    expect(parse(withReason).ok).toBe(false);
    expect(parse({...result,response:{status:'completed'}}).ok).toBe(true);
    for(const response of [{status:'not_run',reason:'arbitrary screen title'}, {status:'failed',reason:null},
      {status:'not_run',reason:'target_not_visible',explanation:'private'}, {reason:'busy'},
      {status:'unknown',reason:'busy'},{status:'not_run',reason:'constructor'}])
      expect(parseClientControlFrame(JSON.stringify({...result,response}),options).ok).toBe(false);
    expect(parseClientControlFrame(JSON.stringify({...withReason,name:'flow_workflow'}),options).ok).toBe(false);
  });
});
