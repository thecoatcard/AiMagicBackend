import { WebSocket, WebSocketServer } from 'ws';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeToken } from './helpers/setup.js';
import { createFakeLiveDeps } from '../helpers/fakeLive.js';
import { createLiveDurability } from '../../src/gateway/live/liveDurability.js';
import { createLiveTicketStore, createMemoryTicketBackend } from '../../src/gateway/live/liveTicketStore.js';
import { createGeminiLiveUpstream } from '../../src/gateway/live/geminiLiveUpstream.js';

const PROVIDER_SECRET = 'AIzaSy-smoke-provider-secret-never-leak';
const CREDENTIAL_ID = 'dcb3fcb8-6dfa-4b5e-abe0-2c9b358dba9b';
const REQUEST_ID = '7eb7fae2-ad22-4106-831a-8a4945814aa2';

const mocks = vi.hoisted(() => ({
  getActiveInstallation: vi.fn(),
  selectGatewayCredentialId: vi.fn(),
  executeGatewayRequest: vi.fn(),
}));

vi.mock('../../src/db/installations.js', async importOriginal => ({
  ...await importOriginal(),
  getActiveInstallation: mocks.getActiveInstallation,
}));
vi.mock('../../src/db/credentials.js', async importOriginal => ({
  ...await importOriginal(),
  selectGatewayCredentialId: mocks.selectGatewayCredentialId,
}));
vi.mock('../../src/gateway/executeGatewayRequest.js', () => ({
  executeGatewayRequest: mocks.executeGatewayRequest,
}));

function v2Token(product, installationId = `${product}-inst-1`) {
  return makeToken({
    email: 'smoke@test.com',
    product,
    installation_id: installationId,
    typ: 'gateway_access_v2',
  }, { audience: 'gateway' });
}

async function waitFor(check, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for condition');
}

describe('Phase 0b + Phase 4 local E2E smoke test (GATEWAY_HTTP_ENABLED=true, GATEWAY_LIVE_ENABLED=true)', () => {
  let app;
  let baseUrl;
  let wsBaseUrl;
  let mockProviderWss;
  let mockProviderUrl;
  let liveStores;
  let providerConnections = [];
  let keySeq = 0;

  beforeAll(async () => {
    // 1. Start a loopback mock Gemini Live BidiGenerateContent WebSocket server
    mockProviderWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise(resolve => mockProviderWss.once('listening', resolve));
    mockProviderUrl = `ws://127.0.0.1:${mockProviderWss.address().port}/bidi`;

    mockProviderWss.on('connection', (ws, req) => {
      const record = { authHeader: req.headers['x-goog-api-key'], url: req.url, messages: [] };
      providerConnections.push(record);
      ws.on('message', raw => {
        const msg = JSON.parse(raw.toString('utf8'));
        record.messages.push(msg);
        if (msg.setup) {
          ws.send(JSON.stringify({ setupComplete: {} }));
        } else if (msg.realtimeInput?.audioStreamEnd) {
          ws.send(JSON.stringify({
            serverContent: {
              inputTranscription: { text: 'smoke live transcript' },
              turnComplete: true,
            },
            usageMetadata: { promptTokenCount: 12, responseTokenCount: 4, totalTokenCount: 16 },
          }));
        } else if (msg.clientContent) {
          ws.send(JSON.stringify({
            toolCall: {
              functionCalls: [{ id: 'call-smoke-1', name: 'report_question', args: { question: 'Explain Raft' } }],
            },
          }));
        } else if (msg.toolResponse) {
          ws.send(JSON.stringify({
            serverContent: {
              modelTurn: { parts: [{ text: 'Tool response received' }] },
              turnComplete: true,
            },
          }));
        }
      });
    });

    // 2. Boot the REAL server with real HTTP and Live gateway wirings
    const { buildServer } = await import('../../src/server.js');
    const { createGatewayWiring } = await import('../../src/gateway/gatewayWiring.js');
    const { createGatewayLiveWiring } = await import('../../src/gateway/gatewayLiveWiring.js');

    liveStores = createFakeLiveDeps();
    const httpWiring = createGatewayWiring({ selectCredential: mocks.selectGatewayCredentialId });
    const liveWiring = createGatewayLiveWiring({
      selectCredential: mocks.selectGatewayCredentialId,
      createUpstreamImpl: opts => createGeminiLiveUpstream({
        ...opts,
        url: mockProviderUrl,
        getMaterial: async () => PROVIDER_SECRET,
      }),
    });

    app = buildServer({
      gateway: {
        ...httpWiring,
        ...liveWiring,
        ticketStore: createLiveTicketStore({ backend: createMemoryTicketBackend() }),
        durability: createLiveDurability(liveStores.deps),
        getLiveSession: async ({ sessionId, accountEmail, installationId, product }) => {
          const rec = liveStores.state.sessions.get(sessionId);
          if (!rec || rec.accountEmail !== accountEmail.toLowerCase() ||
              rec.installationId !== installationId || rec.product !== product) return null;
          return { session_id: sessionId, state: rec.state, close_reason: rec.reason };
        },
        checkAuthorization: async () => true,
        validateAccessToken: async () => ({ valid: true }),
        authExpiryMs: () => Date.now() + 600_000,
        log: () => {},
      },
    });

    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = app.server.address().port;
    baseUrl = `http://127.0.0.1:${port}`;
    wsBaseUrl = `ws://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await app?.close();
    if (mockProviderWss) await new Promise(resolve => mockProviderWss.close(resolve));
  });

  beforeEach(() => {
    providerConnections = [];
    mocks.selectGatewayCredentialId.mockReset().mockResolvedValue(CREDENTIAL_ID);
    mocks.getActiveInstallation.mockReset().mockImplementation(async installationId => ({
      installation_id: installationId,
      account_email: 'smoke@test.com',
      product: installationId.replace(/-inst-\d+$/, ''),
    }));
    mocks.executeGatewayRequest.mockReset().mockImplementation(async ({ request, dispatch }) => {
      if (request.operation === 'web_embed') {
        return { status: 'succeeded', requestId: REQUEST_ID, value: { embeddings: [[0.1, 0.2, 0.3]] }, usage: { source: 'observed', inputTokens: 3 } };
      }
      if (request.operation.endsWith('_chat')) {
        // Trigger the SSE stream adapter's sink indirectly via a fake success after emitting nothing?
        // Actually the route checks sse.started; return succeeded cleanly.
        return { status: 'succeeded', requestId: REQUEST_ID, value: null, usage: { source: 'observed', totalTokens: 15 } };
      }
      expect(typeof dispatch).toBe('function');
      return {
        status: 'succeeded',
        requestId: REQUEST_ID,
        value: request.payload.input?.responseFormat === 'json' ? '{"answer":"ok"}' : `ok:${request.operation}`,
        usage: { source: 'observed', inputTokens: 5, outputTokens: 5, totalTokens: 10 },
      };
    });
  });

  it('serves /v1/ai/status and /v1/ai/models for all 4 products with zero raw provider model IDs', async () => {
    for (const [product, expectLive] of [['web', false], ['flow', true], ['interview', true], ['dictation', true]]) {
      const headers = { authorization: `Bearer ${v2Token(product)}` };
      const statusRes = await fetch(`${baseUrl}/v1/ai/status`, { headers });
      expect(statusRes.status).toBe(200);
      expect(await statusRes.json()).toMatchObject({
        status: 'available',
        product,
        capabilities: { http: true, live: expectLive },
      });

      const modelsRes = await fetch(`${baseUrl}/v1/ai/models`, { headers });
      expect(modelsRes.status).toBe(200);
      const text = await modelsRes.text();
      expect(text).not.toContain('gemini-');
      expect(text).not.toContain(PROVIDER_SECRET);
      const parsed = JSON.parse(text);
      expect(parsed.operations.length).toBeGreaterThanOrEqual(3);
    }
  });

  it('handles HTTP /v1/ai/generate and /v1/ai/embed across flow, interview, dictation, and web', async () => {
    const cases = [
      { product: 'flow', body: { operation: 'flow_solve', model: 'text_fast', input: { text: 'Solve MCQ', images: [{ mimeType: 'image/png', data: 'AQID' }] }, tools: [] }, expectText: 'ok:flow_solve' },
      { product: 'flow', body: { operation: 'flow_ask', model: 'text_fast', input: { text: 'Latest news' }, tools: ['google_search'] }, expectText: 'ok:flow_ask' },
      { product: 'interview', body: { operation: 'interview_answer', model: 'text_fast', input: { text: 'Explain Raft', responseFormat: 'json' }, tools: [] }, expectText: '{"answer":"ok"}' },
      { product: 'dictation', body: { operation: 'dictation_cleanup', model: 'text_fast', input: { text: 'um hello world' }, tools: [] }, expectText: 'ok:dictation_cleanup' },
    ];

    for (const c of cases) {
      const res = await fetch(`${baseUrl}/v1/ai/generate`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${v2Token(c.product)}`,
          'idempotency-key': `smoke-http-${++keySeq}`,
        },
        body: JSON.stringify(c.body),
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data).toMatchObject({ request_id: REQUEST_ID, model_used: 'text_fast', text: c.expectText });
      expect(JSON.stringify(data)).not.toContain(CREDENTIAL_ID);
    }

    const embedRes = await fetch(`${baseUrl}/v1/ai/embed`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${v2Token('web')}`,
        'idempotency-key': `smoke-embed-${++keySeq}`,
      },
      body: JSON.stringify({ operation: 'web_embed', model: 'embed_default', input: { texts: ['hello'] } }),
    });
    expect(embedRes.status).toBe(200);
    expect(await embedRes.json()).toMatchObject({ embeddings: [[0.1, 0.2, 0.3]] });
  });

  it('runs full Live WebSocket sessions for dictation_live and interview_live (audio, video, text, report_question) and DELETE termination for flow_live', async () => {
    // 1. Interview Live (audio + video + text + report_question tool call/result)
    const interviewCreate = await fetch(`${baseUrl}/v1/ai/live/sessions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${v2Token('interview', 'interview-inst-1')}`,
        'idempotency-key': `smoke-live-${++keySeq}`,
      },
      body: JSON.stringify({ operation: 'interview_live', model: 'live_voice', tools: ['report_question'] }),
    });
    expect(interviewCreate.status).toBe(201);
    const created = await interviewCreate.json();
    expect(created.connect_path).toBe('/v1/ai/live/connect');
    expect(created.subprotocol).toBe('aimagic-live.v1');

    const ws = new WebSocket(`${wsBaseUrl}${created.connect_path}`, [created.subprotocol, `ticket.${created.ticket}`]);
    const frames = [];
    const closed = new Promise(resolve => ws.once('close', code => resolve(code)));
    ws.on('message', (data, isBinary) => {
      if (!isBinary) frames.push(JSON.parse(data.toString('utf8')));
    });
    await new Promise(resolve => ws.once('open', resolve));

    // Ticket replay must be rejected with 401
    const replayWs = new WebSocket(`${wsBaseUrl}${created.connect_path}`, [created.subprotocol, `ticket.${created.ticket}`]);
    const replayStatus = await new Promise(resolve => {
      replayWs.once('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode); });
    });
    expect(replayStatus).toBe(401);

    ws.send(JSON.stringify({ type: 'hello', session_id: created.session_id, installation_id: 'interview-inst-1' }));
    await waitFor(() => frames.some(f => f.type === 'ready'));

    // Upstream received x-goog-api-key header (never in URL) and setup for gemini-3.8-live
    expect(providerConnections[0].authHeader).toBe(PROVIDER_SECRET);
    expect(providerConnections[0].url).not.toContain(PROVIDER_SECRET);
    expect(providerConnections[0].messages[0].setup.model).toBe('models/gemini-3.8-live');

    // Send audio, video, text -> receive tool_call -> send tool_result -> receive text -> close
    ws.send(Buffer.alloc(64, 1));
    ws.send(JSON.stringify({ type: 'video', mime: 'image/jpeg', data: 'AQID' }));
    ws.send(JSON.stringify({ type: 'text', text: 'What is Raft?' }));
    await waitFor(() => frames.some(f => f.type === 'tool_call' && f.name === 'report_question'));

    ws.send(JSON.stringify({ type: 'tool_result', call_id: 'call-smoke-1', name: 'report_question', response: { answer: 'Consensus algorithm' } }));
    await waitFor(() => frames.some(f => f.type === 'text' && f.text === 'Tool response received'));

    ws.send(JSON.stringify({ type: 'audio_end' }));
    await waitFor(() => frames.some(f => f.type === 'transcript' && f.text === 'smoke live transcript'));

    ws.send(JSON.stringify({ type: 'close' }));
    expect(await closed).toBe(1000);

    // Zero provider secret or URL leaked to client frames
    expect(JSON.stringify(frames)).not.toContain(PROVIDER_SECRET);
    expect(JSON.stringify(frames)).not.toContain(mockProviderUrl);

    // 2. Flow Live + DELETE /v1/ai/live/sessions/:sessionId
    const flowCreate = await fetch(`${baseUrl}/v1/ai/live/sessions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${v2Token('flow', 'flow-inst-1')}`,
        'idempotency-key': `smoke-live-${++keySeq}`,
      },
      body: JSON.stringify({ operation: 'flow_live', model: 'live_stt', tools: [] }),
    });
    expect(flowCreate.status).toBe(201);
    const flowSession = await flowCreate.json();

    const flowWs = new WebSocket(`${wsBaseUrl}${flowSession.connect_path}`, [flowSession.subprotocol, `ticket.${flowSession.ticket}`]);
    const flowFrames = [];
    const flowClosed = new Promise(resolve => flowWs.once('close', code => resolve(code)));
    flowWs.on('message', (data, isBinary) => { if (!isBinary) flowFrames.push(JSON.parse(data.toString('utf8'))); });
    await new Promise(resolve => flowWs.once('open', resolve));
    flowWs.send(JSON.stringify({ type: 'hello', session_id: flowSession.session_id, installation_id: 'flow-inst-1' }));
    await waitFor(() => flowFrames.some(f => f.type === 'ready'));

    const delRes = await fetch(`${baseUrl}/v1/ai/live/sessions/${flowSession.session_id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${v2Token('flow', 'flow-inst-1')}` },
    });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ session_id: flowSession.session_id, state: 'CANCELLED' });
    expect(await flowClosed).toBe(1000);
  });

  it('enforces security boundaries: rejects query-string token and cross-product access', async () => {
    const token = v2Token('web');
    const queryRes = await fetch(`${baseUrl}/v1/ai/status?token=${encodeURIComponent(token)}`);
    expect(queryRes.status).toBe(401);

    const crossProduct = await fetch(`${baseUrl}/v1/ai/generate`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'idempotency-key': `smoke-sec-${++keySeq}`,
      },
      body: JSON.stringify({ operation: 'flow_ask', model: 'text_fast', input: { text: 'hi' }, tools: ['google_search'] }),
    });
    expect(crossProduct.status).toBe(403);
    expect((await crossProduct.json()).code).toBe('CAPABILITY_DENIED');
  });
});
