import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const stores = vi.hoisted(() => ({ getCredential: vi.fn(), stream: vi.fn(), generate: vi.fn() }));
vi.mock('../../src/db/credentials.js', async importOriginal => ({
  ...await importOriginal(), getActiveCredentialMaterial: stores.getCredential,
}));
vi.mock('../../src/services/gemini.js', async importOriginal => ({
  ...await importOriginal(), streamGenerateContent: stores.stream, generateContent: stores.generate,
}));

import { authorizeGatewayCapability, GATEWAY_CAPABILITY_PROFILES as profiles, GATEWAY_POLICY_VERSION } from '../../src/gateway/capabilityPolicy.js';
import { parseControlProposal } from '../../src/gateway/controlAction.js';
import { buildProviderOptions } from '../../src/gateway/geminiRequestOptions.js';
import { createGeminiStreamDispatch } from '../../src/gateway/geminiStreamAdapter.js';
import { estimateTokens } from '../../src/gateway/gatewayWiring.js';
import { parseGenerateInput, TOOL_LIMITS } from '../../src/gateway/requestContract.js';
import { createSseStream } from '../../src/gateway/sseStream.js';

const declaration = {
  name: 'run_app_tool', description: 'Run a connected app tool.',
  parameters: { type: 'object', properties: { tool: { type: 'string' } }, required: ['tool'] },
};
const withTools = (extra = {}) => ({
  text: 'go', toolProfile: 'flow_apps', functionDeclarations: [declaration], ...extra,
});
const authorize = (operation, input, tools = [], product = 'flow') =>
  authorizeGatewayCapability({ product, operation, model: 'text_fast', input, tools }, profiles);

describe('request contract: tool fields', () => {
  it('accepts a profile with declarations and copies them', () => {
    const parsed = parseGenerateInput(withTools(), { providerContext: true });
    expect(parsed.toolProfile).toBe('flow_apps');
    expect(parsed.functionDeclarations).toEqual([declaration]);
    expect(parsed.functionDeclarations[0]).not.toBe(declaration);
  });

  it('accepts flow_control as a profile name', () => {
    expect(parseGenerateInput(withTools({ toolProfile: 'flow_control' }), { providerContext: true })).not.toBeNull();
  });

  it.each([
    ['unknown profile', withTools({ toolProfile: 'flow_admin' })],
    ['profile without declarations', { text: 'go', toolProfile: 'flow_apps' }],
    ['declarations without profile', { text: 'go', functionDeclarations: [declaration] }],
    ['empty declarations', withTools({ functionDeclarations: [] })],
    ['too many declarations', withTools({ functionDeclarations: Array.from({ length: 17 }, (_, i) => ({ ...declaration, name: `t${i}` })) })],
    ['bad name', withTools({ functionDeclarations: [{ ...declaration, name: '1bad' }] })],
    ['name with a dash', withTools({ functionDeclarations: [{ ...declaration, name: 'a-b' }] })],
    ['name over 64 chars', withTools({ functionDeclarations: [{ ...declaration, name: 'a'.repeat(65) }] })],
    ['duplicate names', withTools({ functionDeclarations: [declaration, declaration] })],
    ['description over 1 KiB', withTools({ functionDeclarations: [{ ...declaration, description: 'd'.repeat(1025) }] })],
    ['missing description', withTools({ functionDeclarations: [{ name: 'x', parameters: {} }] })],
    ['schema over 8 KiB', withTools({ functionDeclarations: [{ ...declaration, parameters: { type: 'object', x: 'p'.repeat(8200) } }] })],
    ['schema is an array', withTools({ functionDeclarations: [{ ...declaration, parameters: [] }] })],
    ['schema too deep', withTools({ functionDeclarations: [{ ...declaration, parameters: JSON.parse('{"a":'.repeat(14) + '1' + '}'.repeat(14)) }] })],
    ['extra key on a declaration', withTools({ functionDeclarations: [{ ...declaration, raw: {} }] })],
  ])('rejects %s', (_, input) => {
    expect(parseGenerateInput(input, { providerContext: true })).toBeNull();
  });

  it('accepts tool calls and results in history and keeps text optional', () => {
    const history = [
      { role: 'user', text: 'check mail' },
      { role: 'model', toolCalls: [{ id: 'c1', name: 'run_app_tool', args: { tool: 'GMAIL' }, thoughtSignature: 'sig' }] },
      { role: 'user', toolResults: [{ id: 'c1', name: 'run_app_tool', result: { count: 2 } }] },
    ];
    const parsed = parseGenerateInput(withTools({ history }), { providerContext: true });
    expect(parsed.history[1]).toEqual({ role: 'model', text: '', toolCalls: history[1].toolCalls });
    expect(parsed.history[2].toolResults[0].result).toEqual({ count: 2 });
  });

  it('accepts a primitive tool result', () => {
    const history = [{ role: 'user', toolResults: [{ id: 'c1', name: 'x', result: 'ok' }] }];
    expect(parseGenerateInput(withTools({ history }), { providerContext: true })).not.toBeNull();
  });

  const call = { id: 'c1', name: 'run_app_tool', args: {} };
  const result = { id: 'c1', name: 'run_app_tool', result: {} };
  it.each([
    ['calls on a user turn', [{ role: 'user', toolCalls: [call] }]],
    ['results on a model turn', [{ role: 'model', toolResults: [result] }]],
    ['calls and results together', [{ role: 'model', toolCalls: [call], toolResults: [result] }]],
    ['empty calls', [{ role: 'model', toolCalls: [] }]],
    ['too many calls', [{ role: 'model', toolCalls: Array.from({ length: 17 }, () => call) }]],
    ['bad call name', [{ role: 'model', toolCalls: [{ ...call, name: 'bad name' }] }]],
    ['missing call id', [{ role: 'model', toolCalls: [{ name: 'x', args: {} }] }]],
    ['args not an object', [{ role: 'model', toolCalls: [{ ...call, args: 'x' }] }]],
    ['args over 16 KiB', [{ role: 'model', toolCalls: [{ ...call, args: { a: 'x'.repeat(17000) } }] }]],
    ['result over 16 KiB', [{ role: 'user', toolResults: [{ ...result, result: 'x'.repeat(17000) }] }]],
    ['result missing', [{ role: 'user', toolResults: [{ id: 'c1', name: 'x' }] }]],
    ['result is undefined-like', [{ role: 'user', toolResults: [{ id: 'c1', name: 'x', result: () => 1 }] }]],
    ['oversize signature', [{ role: 'model', toolCalls: [{ ...call, thoughtSignature: 's'.repeat(5000) }] }]],
    ['extra key on a result', [{ role: 'user', toolResults: [{ ...result, extra: 1 }] }]],
    ['non-string text on a tool turn', [{ role: 'model', text: 5, toolCalls: [call] }]],
  ])('rejects history with %s', (_, history) => {
    expect(parseGenerateInput(withTools({ history }), { providerContext: true })).toBeNull();
  });

  it('rejects tool history turns when no tool profile was sent', () => {
    expect(parseGenerateInput({ text: 'go', history: [{ role: 'model', toolCalls: [call] }] }, { providerContext: true })).toBeNull();
  });

  it('still requires text on plain history turns and rejects unknown keys', () => {
    expect(parseGenerateInput({ text: 'go', history: [{ role: 'user', text: ' ' }] })).toBeNull();
    expect(parseGenerateInput({ text: 'go', history: [{ role: 'user', text: 'a', other: 1 }] })).toBeNull();
  });

  it('absent fields leave the parsed input unchanged', () => {
    const parsed = parseGenerateInput({ text: 'go', history: [{ role: 'user', text: 'a' }, { role: 'model', text: 'b' }] });
    expect(parsed).toEqual({ text: 'go', history: [{ role: 'user', text: 'a' }, { role: 'model', text: 'b' }] });
    expect(Object.keys(parsed)).not.toContain('toolProfile');
  });

  it('keeps the documented limits', () => {
    expect(TOOL_LIMITS).toMatchObject({ maxDeclarations: 16, maxSchemaBytes: 8192, maxDescriptionBytes: 1024, maxArgsBytes: 16384, maxResultBytes: 16384 });
  });
});

describe('capability policy: toolProfile', () => {
  const parsed = () => parseGenerateInput(withTools(), { providerContext: true });

  it('allows flow_chat with flow_apps and flow_control', () => {
    expect(authorize('flow_chat', parsed()).allowed).toBe(true);
    expect(authorize('flow_chat', { ...parsed(), toolProfile: 'flow_control' }).allowed).toBe(true);
  });

  it.each(['flow_solve', 'flow_ask', 'flow_cleanup', 'flow_command', 'flow_control'])('denies a tool profile on %s', operation => {
    expect(authorize(operation, parsed()).reason).toBe('tool_not_allowed');
  });

  it('denies other products and unknown profile values', () => {
    expect(authorize('web_chat', parsed(), [], 'web').reason).toBe('tool_not_allowed');
    expect(authorize('api_chat', parsed(), [], 'api').reason).toBe('tool_not_allowed');
    expect(authorize('flow_chat', { ...parsed(), toolProfile: 'flow_admin' }).reason).toBe('tool_not_allowed');
  });

  it('denies declarations without a profile, and tool history without a profile', () => {
    expect(authorize('flow_chat', { text: 'a', functionDeclarations: [declaration] }).reason).toBe('tool_not_allowed');
    expect(authorize('flow_chat', { text: 'a', history: [{ role: 'model', text: '', toolCalls: [] }] }).reason).toBe('tool_not_allowed');
  });

  it('denies mixing with named tools or JSON mode', () => {
    expect(authorize('flow_chat', parsed(), ['google_search']).reason).toBe('tool_not_allowed');
    expect(authorize('flow_chat', { ...parsed(), responseFormat: 'json' }).reason).toBe('tool_not_allowed');
  });

  it('counts tool payloads in the history budget', () => {
    const big = { text: 'a', history: [{ role: 'model', text: '', toolCalls: [{ id: 'a', name: 'x', args: { v: 'x'.repeat(200) } }] }] };
    const profile = { ...profiles.flow.flow_chat, context: { ...profiles.flow.flow_chat.context, maxHistoryBytes: 100 } };
    const custom = { flow: { flow_chat: profile } };
    const request = { product: 'flow', operation: 'flow_chat', model: 'text_fast', input: { ...big, toolProfile: 'flow_apps', functionDeclarations: [declaration] } };
    expect(authorizeGatewayCapability(request, custom).reason).toBe('history_too_long');
  });

  it('absent fields behave as before, google_search stays allowed on flow_chat', () => {
    expect(authorize('flow_chat', { text: 'hello' }, ['google_search']).allowed).toBe(true);
    expect(authorize('flow_chat', { text: 'hello', history: [{ role: 'user', text: 'a' }] }).allowed).toBe(true);
    expect(authorize('flow_cleanup', { text: 'hello' }, ['google_search']).reason).toBe('tool_not_allowed');
  });

  it('bumps the policy version', () => {
    expect(GATEWAY_POLICY_VERSION).toBe('2026-12-22.1');
  });
});

describe('provider options', () => {
  it('builds exactly the same options as before when the fields are absent', () => {
    const request = { history: [{ role: 'user', text: 'a' }, { role: 'model', text: 'b' }], tools: ['google_search'], temperature: 0.5 };
    expect(buildProviderOptions({ maxOutputTokens: 100, request })).toEqual({
      maxOutputTokens: 100, history: [{ role: 'user', text: 'a' }, { role: 'model', text: 'b' }],
      temperature: 0.5, tools: [{ googleSearch: {} }],
    });
    expect(buildProviderOptions({ maxOutputTokens: null })).toEqual({});
  });

  it('maps declarations, calls and results to provider shapes', () => {
    const options = buildProviderOptions({
      maxOutputTokens: null,
      request: {
        functionDeclarations: [declaration],
        history: [
          { role: 'user', text: 'check' },
          { role: 'model', text: '', toolCalls: [{ id: 'c1', name: 'run_app_tool', args: { tool: 'T' } }, { id: 'c2', name: 'run_app_tool', args: {}, thoughtSignature: 'sig' }] },
          { role: 'user', text: '', toolResults: [{ id: 'c1', name: 'run_app_tool', result: { ok: true } }] },
        ],
      },
    });
    expect(options.tools).toEqual([{ functionDeclarations: [declaration] }]);
    expect(options.history[0]).toEqual({ role: 'user', text: 'check' });
    expect(options.history[1].parts).toEqual([
      { functionCall: { id: 'c1', name: 'run_app_tool', args: { tool: 'T' } }, thoughtSignature: 'skip_thought_signature_validator' },
      { functionCall: { id: 'c2', name: 'run_app_tool', args: {} }, thoughtSignature: 'sig' },
    ]);
    expect(options.history[2].parts).toEqual([{ functionResponse: { id: 'c1', name: 'run_app_tool', response: { result: { ok: true } } } }]);
  });

  it('estimates more tokens only when tool fields are present', () => {
    const profile = profiles.flow.flow_chat;
    const base = { text: 'go' };
    const withDecl = { ...base, functionDeclarations: [declaration] };
    expect(estimateTokens(profile, withDecl)).toBeGreaterThan(estimateTokens(profile, base));
    expect(estimateTokens(profile, base)).toBe(estimateTokens(profile, { ...base }));
  });
});

describe('stream adapter: function calls', () => {
  const credentialId = 'eb97d533-4b5d-4111-aa80-e4b72c99360c';
  const requestId = '7eb7fae2-ad22-4106-831a-8a4945814aa2';
  const settings = { providerModel: 'gemini-2.5-flash', text: 'Prompt', maxOutputTokens: null, maxUpstreamBytes: 65536, maxLineBytes: 65536 };
  const line = (parts, extra = {}) => `data: ${JSON.stringify({ candidates: [{ content: { parts }, ...extra }] })}\n\n`;
  function sinkFake() {
    const events = [];
    return {
      events,
      start: vi.fn(async () => {}),
      delta: vi.fn(async text => { events.push(['delta', text]); }),
      toolCall: vi.fn(async call => { events.push(['tool_call', call]); }),
    };
  }
  function body(...chunks) {
    const stream = new PassThrough();
    for (const chunk of chunks) stream.write(chunk);
    stream.end();
    return stream;
  }
  const run = (sink, request) => createGeminiStreamDispatch({ ...settings, request })(sink)({
    requestId, credentialId, signal: new AbortController().signal,
  });

  beforeEach(() => {
    vi.resetAllMocks();
    stores.getCredential.mockResolvedValue('fixture-key-material');
  });

  it('emits one tool call per function call and ends normally', async () => {
    stores.stream.mockResolvedValue({
      status: 200,
      bodyStream: body(line([{ text: 'Checking.' }, { functionCall: { id: 'a1', name: 'run_app_tool', args: { tool: 'T' } }, thoughtSignature: 'sig' }, { functionCall: { name: 'run_app_tool', args: { tool: 'U' } } }], { finishReason: 'STOP' })),
    });
    const sink = sinkFake();
    const outcome = await run(sink, { functionDeclarations: [declaration] });
    expect(outcome.status).toBe('SUCCEEDED');
    expect(sink.events[0]).toEqual(['delta', 'Checking.']);
    expect(sink.events[1]).toEqual(['tool_call', { id: 'a1', name: 'run_app_tool', args: { tool: 'T' }, thoughtSignature: 'sig' }]);
    expect(sink.events[2][1]).toMatchObject({ name: 'run_app_tool', args: { tool: 'U' }, id: expect.stringMatching(/^call_/) });
    expect(stores.stream.mock.calls[0][3].tools).toEqual([{ functionDeclarations: [declaration] }]);
  });

  it('fails the stream on an undeclared function name', async () => {
    stores.stream.mockResolvedValue({ status: 200, bodyStream: body(line([{ functionCall: { name: 'other', args: {} } }], { finishReason: 'STOP' })) });
    const sink = sinkFake();
    await expect(run(sink, { functionDeclarations: [declaration] })).rejects.toThrow();
    expect(sink.toolCall).not.toHaveBeenCalled();
  });

  it('fails the stream on oversize arguments', async () => {
    const args = { v: 'x'.repeat(TOOL_LIMITS.maxArgsBytes + 10) };
    stores.stream.mockResolvedValue({ status: 200, bodyStream: body(line([{ functionCall: { name: 'run_app_tool', args } }], { finishReason: 'STOP' })) });
    await expect(createGeminiStreamDispatch({ ...settings, maxUpstreamBytes: 1 << 20, maxLineBytes: 1 << 20, request: { functionDeclarations: [declaration] } })(sinkFake())({
      requestId, credentialId, signal: new AbortController().signal,
    })).rejects.toThrow();
  });

  it('still rejects a function call when no declarations were sent (regression)', async () => {
    stores.stream.mockResolvedValue({ status: 200, bodyStream: body(line([{ functionCall: { name: 'run_app_tool', args: {} } }], { finishReason: 'STOP' })) });
    const sink = sinkFake();
    await expect(run(sink, {})).rejects.toThrow();
    expect(sink.toolCall).not.toHaveBeenCalled();
  });
});

describe('sse tool_call event', () => {
  function fakeReply() {
    const res = new PassThrough();
    res.writeHead = vi.fn();
    const chunks = [];
    res.on('data', chunk => chunks.push(chunk.toString()));
    return { reply: { raw: res, hijack() {}, getHeaders: () => ({}) }, chunks };
  }
  const limits = { maxEvents: 20, maxEventBytes: 65536, maxStreamBytes: 1 << 20, drainTimeoutMs: 1000 };

  it('writes a tool_call frame between started and the terminal event', async () => {
    const { reply, chunks } = fakeReply();
    const sse = createSseStream({ reply, signal: new AbortController().signal, limits });
    await sse.start('req-1', 'gemini');
    await sse.delta('hi');
    await sse.toolCall({ id: 'c1', name: 'run_app_tool', args: { tool: 'T' }, thoughtSignature: 'sig' });
    await sse.finish('completed', { state: 'SUCCEEDED' });
    await new Promise(resolve => setImmediate(resolve));
    const frames = chunks.join('').trim().split('\n\n');
    expect(frames.map(frame => frame.split('\n')[1])).toEqual(['event: started', 'event: delta', 'event: tool_call', 'event: completed']);
    const data = JSON.parse(frames[2].split('\n')[2].slice(6));
    expect(data).toMatchObject({ event_id: 3, request_id: 'req-1', id: 'c1', name: 'run_app_tool', args: { tool: 'T' }, thought_signature: 'sig' });
  });

  it('omits thought_signature when there is none', async () => {
    const { reply, chunks } = fakeReply();
    const sse = createSseStream({ reply, signal: new AbortController().signal, limits });
    await sse.start('req-1', 'gemini');
    await sse.toolCall({ id: 'c1', name: 'x', args: {} });
    const frame = chunks.join('').split('\n\n')[1];
    expect(JSON.parse(frame.split('\n')[2].slice(6))).not.toHaveProperty('thought_signature');
  });
});

describe('flow_control operation', () => {
  const profile = profiles.flow.flow_control;
  const png = Buffer.alloc(100, 1).toString('base64');
  const image = { mimeType: 'image/png', data: png };

  it('is a bounded, JSON-only generate operation with its own limits', () => {
    expect(profile).toMatchObject({ kind: 'generate', jsonOnly: true, outputSchema: 'control_action', imagesOnly: true, toolProfiles: [] });
    expect(profile.context.maxHistoryTurns).toBe(0);
    expect(profile.maxOutputTokens).toBeLessThanOrEqual(2048);
    expect(profile.limits).not.toBe(profiles.flow.flow_chat.limits);
  });

  it('allows text with one image and a system instruction', () => {
    expect(authorize('flow_control', { text: 'task', systemInstruction: 's', images: [image] }).allowed).toBe(true);
    expect(authorize('flow_control', { text: 'task' }).allowed).toBe(true);
  });

  it('denies history, two images, files, oversize text and tools', () => {
    expect(authorize('flow_control', { text: 't', history: [{ role: 'user', text: 'a' }] }).reason).toBe('history_too_long');
    expect(authorize('flow_control', { text: 't', images: [image, image] }).reason).toBe('attachment_not_allowed');
    expect(authorize('flow_control', { text: 't', files: [{ mimeType: 'text/plain', data: png }] }).reason).toBe('attachment_not_allowed');
    expect(authorize('flow_control', { text: 'a'.repeat(profile.maxInputBytes + 1) }).reason).toBe('input_too_large');
    expect(authorize('flow_control', { text: 't' }, ['google_search']).reason).toBe('tool_not_allowed');
    expect(authorize('flow_control', { text: 't', systemInstruction: 's'.repeat(17000) }).reason).toBe('input_too_large');
  });

  it('is denied for other products', () => {
    expect(authorize('flow_control', { text: 't' }, [], 'web').reason).toBe('policy_unavailable');
  });

  it('forces JSON output at the provider whatever the client sent', async () => {
    const { createGatewayWiring } = await import('../../src/gateway/gatewayWiring.js');
    const generateContent = stores.generate;
    generateContent.mockResolvedValue({ status: 200, data: { candidates: [{ content: { parts: [{ text: '{}' }] }, finishReason: 'STOP' }] } });
    stores.getCredential.mockResolvedValue('fixture-key-material');
    const credentialId = 'dcb3fcb8-6dfa-4b5e-abe0-2c9b358dba9b';
    const wiring = createGatewayWiring({ selectCredential: async () => credentialId, fastPathFor: () => false });
    const prepared = await wiring.prepare({
      user: { product: 'flow', email: 'u@test.com', installationId: 'i-1' }, profile,
      input: { operation: 'flow_control', model: 'text_fast', input: { text: 'task' }, tools: [] }, signal: new AbortController().signal,
    });
    await prepared.dispatch({ credentialId, signal: new AbortController().signal, requestId: 'r' }).catch(() => {});
    const options = generateContent.mock.calls[0][3];
    expect(options.generationConfig).toEqual({ responseMimeType: 'application/json' });
    expect(options.maxOutputTokens).toBe(1024);
  });
});

describe('control proposal shape', () => {
  const ok = { action: { kind: 'click', targetRef: 'e12' }, risk: 'write', reason: 'Open the form' };

  it.each(['click', 'type', 'key', 'scroll', 'navigate', 'fill', 'wait', 'done', 'ask_user'])('accepts kind %s', kind => {
    expect(parseControlProposal({ ...ok, action: { kind } })).toEqual({ action: { kind }, risk: 'write', reason: 'Open the form' });
  });

  it('accepts a JSON string and all optional fields', () => {
    const full = { action: { kind: 'scroll', targetRef: 'a', text: 't', keys: 'Enter', url: 'https://x.test', dx: 0, dy: -40.5 }, risk: 'read', reason: 'r' };
    expect(parseControlProposal(JSON.stringify(full))).toEqual(full);
  });

  it.each([
    ['not JSON', 'nope'],
    ['an array', []],
    ['unknown kind', { ...ok, action: { kind: 'format_disk' } }],
    ['unknown risk', { ...ok, risk: 'low' }],
    ['missing reason', { action: ok.action, risk: 'read' }],
    ['extra top key', { ...ok, extra: 1 }],
    ['extra action key', { ...ok, action: { kind: 'click', selector: '#a' } }],
    ['targetRef too long', { ...ok, action: { kind: 'click', targetRef: 'a'.repeat(300) } }],
    ['text over 8 KiB', { ...ok, action: { kind: 'type', text: 'a'.repeat(9000) } }],
    ['url over 2 KiB', { ...ok, action: { kind: 'navigate', url: 'a'.repeat(2100) } }],
    ['dx not a number', { ...ok, action: { kind: 'scroll', dx: '5' } }],
    ['dy infinite', { ...ok, action: { kind: 'scroll', dy: 1e9 } }],
    ['reason too long', { ...ok, reason: 'r'.repeat(1100) }],
    ['no action', { risk: 'read', reason: 'r' }],
  ])('rejects %s', (_, value) => {
    expect(parseControlProposal(value)).toBeNull();
  });
});
it('SSE recovery proof is exact text-frame metadata, never raw output or tool-call recovery',async()=>{
 const {createHash}=await import('node:crypto');
 const signal=new AbortController().signal,limits={maxEvents:20,maxEventBytes:65536,maxStreamBytes:1<<20,drainTimeoutMs:1000};
 const make=()=>{const res=new PassThrough();res.writeHead=vi.fn();res.resume();return {raw:res,hijack(){},getHeaders:()=>({})};};
 const requestId='7eb7fae2-ad22-4106-831a-8a4945814aa2',sse=createSseStream({reply:make(),signal,limits,recoveryProofEnabled:true});
 await sse.start(requestId,'fixture');await sse.delta('One');await sse.delta('Two');
 const proof=sse.recoveryProof();expect(proof).toEqual({version:1,kind:'text',digest:createHash('sha256').update(JSON.stringify([requestId,2,'One'])+'\n').update(JSON.stringify([requestId,3,'Two'])+'\n').digest('hex'),event_count:3,byte_count:6});
 expect(JSON.stringify(proof)).not.toContain('One');await sse.toolCall({id:'c',name:'read',args:{}});expect(sse.recoveryProof()).toBeNull();await sse.finish('completed',{state:'SUCCEEDED'});
});
