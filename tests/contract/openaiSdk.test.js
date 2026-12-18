import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import OpenAI, { AuthenticationError, RateLimitError } from 'openai';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../../src/config.js';
import { generateApiKey, hashApiKey } from '../../src/developer/apiKeys.js';
import { buildServer } from '../../src/server.js';

vi.mock('../../src/redis/systemConfig.js', async original => ({
  ...await original(),
  getSystemConfigCached: vi.fn(async key => key === 'developer_api_enabled' ? '1' : null),
  isGenerationEnabled: vi.fn().mockResolvedValue(true),
}));

const state = vi.hoisted(() => ({
  admit: vi.fn(), finish: vi.fn(), ring: {
    lease: vi.fn(() => 'sdk-test-token'), cachedMaterial: vi.fn(() => 'sdk-private-material'),
    release: vi.fn(), selectCached: vi.fn(),
  },
}));
vi.mock('../../src/gateway/fast/fastStore.js', async original => {
  const actual = await original();
  return {
    ...actual,
    fastAdmit: args => state.admit(args),
    fastFinish: args => state.finish(args),
  };
});
vi.mock('../../src/gateway/fast/keyRing.js', async original => ({
  ...await original(), keyRing: state.ring,
}));
vi.mock('../../src/developer/keyRateLimit.js', async original => ({
  ...await original(),
  checkKeyRate: vi.fn(async () => ({ allowed: true, limit: 60, remaining: 59, resetSeconds: 30 })),
}));

const requestId = 'a3a738c4-eeb5-4d14-9dd9-e62632056d68';
const usage = { source: 'observed', inputTokens: 12, outputTokens: 4, totalTokens: 16 };
const publicUsage = { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 };
const limits = { maxEvents: 8, maxEventBytes: 1024, maxStreamBytes: 4096, drainTimeoutMs: 500 };
const execFileAsync = promisify(execFile);
const initialConfig = { enabled: config.developerApiEnabled, pepper: config.developerKeyPepper };
const records = new Map();
const lookupKey = vi.fn(async hash => records.get(hash));
let app;
let address;
let apiKey;
let client;

function prepared(profile) {
  return {
    credentialId: randomUUID(),
    reservation: { limits: profile.limits, units: { requests: 1, tokens: 5, concurrent: 1 },
      quotaTtlSeconds: profile.quotaTtlSeconds, leaseTtlSeconds: profile.leaseTtlSeconds },
    maxProviderMs: profile.maxProviderMs,
  };
}

function admit() {
  return { status: 'created', requestId, lease: { leaseToken: 'sdk-test-lease' }, createdMs: Date.now() };
}

beforeAll(async () => {
  config.developerApiEnabled = true;
  config.developerKeyPepper = 'sdk-test-pepper-that-is-at-least-32-chars';
  const gateway = {
    prepare: vi.fn(async ({ profile }) => ({
      ...prepared(profile), dispatch: async () => ({ status: 'SUCCEEDED', value: 'Hello from AiMagic.', usage }),
    })),
    prepareStream: vi.fn(async ({ profile }) => ({
      ...prepared(profile), limits,
      createDispatch: sink => async () => {
        await sink.start(requestId, 'private-upstream-data');
        await sink.delta('Hello ');
        await sink.delta('stream.');
        return { status: 'SUCCEEDED', usage };
      },
    })),
    prepareEmbed: vi.fn(async ({ profile, input }) => ({
      ...prepared(profile), dispatch: async () => ({ status: 'SUCCEEDED',
        value: { embeddings: input.input.texts.map((_, i) => [0.1 + i, 0.2 + i]) }, usage }),
    })),
  };
  app = buildServer({ developerApi: { gateway, lookupKey }, isReady: () => true });
  await app.listen({ host: '127.0.0.1', port: 0 });
  address = await app.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  apiKey = generateApiKey();
  const email = 'sdk-contract@test.invalid';
  records.set(hashApiKey(apiKey), {
    keyId: randomUUID(), accountEmail: email, scopes: ['chat', 'embeddings'], revoked: false,
    account: { plan: 'premium', role: 'user', status: 'active', developerApiAccess: true, premiumExpiresAt: null },
  });
  client = new OpenAI({ apiKey, baseURL: `http://127.0.0.1:${port}/api/v1`, maxRetries: 0 });
});

beforeEach(() => {
  state.admit.mockReset().mockImplementation(({ request }) => request.idempotencyKey === 'force-rate-limit'
    ? { status: 'denied', reason: 'test quota' }
    : admit());
  state.finish.mockReset();
  lookupKey.mockClear();
});

afterAll(async () => {
  await app?.close();
  config.developerApiEnabled = initialConfig.enabled;
  config.developerKeyPepper = initialConfig.pepper;
});

describe('official OpenAI Node SDK contract', () => {
  it('SDK chat.completions.create returns text and usage', async () => {
    const result = await client.chat.completions.create({
      model: 'aimagic-fast', messages: [{ role: 'user', content: 'Hello' }],
    });
    expect(result.choices[0].message.content).toBe('Hello from AiMagic.');
    expect(result.usage).toEqual(publicUsage);
  });

  it('SDK stream yields deltas and ends', async () => {
    const stream = await client.chat.completions.create({
      model: 'aimagic-fast', messages: [{ role: 'user', content: 'Hello' }], stream: true,
    });
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    expect(chunks.map(chunk => chunk.choices[0]?.delta?.content).filter(Boolean).join('')).toBe('Hello stream.');
    expect(chunks.at(-1).choices[0].finish_reason).toBe('stop');
    expect(state.finish).toHaveBeenCalled();
  });

  it('SDK embeddings.create returns vectors', async () => {
    const result = await client.embeddings.create({ model: 'aimagic-embed', input: ['first', 'second'] });
    expect(result.data.map(item => item.embedding)).toEqual([[0.1, 0.2], [1.1, 1.2]]);
    expect(result.usage).toEqual({ prompt_tokens: 12, total_tokens: 16 });
  });

  it('SDK models.list returns the aliases', async () => {
    const result = await client.models.list();
    expect(result.data.map(item => item.id)).toEqual(['aimagic-fast', 'aimagic-embed']);
  });

  it('SDK surfaces a 429 as RateLimitError', async () => {
    await expect(client.chat.completions.create({
      model: 'aimagic-fast', messages: [{ role: 'user', content: 'Hello' }],
    }, { headers: { 'Idempotency-Key': 'force-rate-limit' } })).rejects.toBeInstanceOf(RateLimitError);
  });

  it('SDK surfaces a bad key as AuthenticationError', async () => {
    const badClient = new OpenAI({ apiKey: 'not-a-valid-key', baseURL: client.baseURL, maxRetries: 0 });
    await expect(badClient.models.list()).rejects.toBeInstanceOf(AuthenticationError);
    expect(lookupKey).not.toHaveBeenCalled();
  });

  it.skipIf(!process.env.AIMAGIC_PYTHON)('official Python SDK supports chat, SSE, embeddings, models and typed errors', async () => {
    const port = app.server.address().port;
    const { stdout, stderr } = await execFileAsync(process.env.AIMAGIC_PYTHON, [
      'tests/contract/pythonSdkSmoke.py',
    ], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        AIMAGIC_TEST_BASE_URL: `http://127.0.0.1:${port}/api/v1`,
        AIMAGIC_TEST_API_KEY: apiKey,
      },
      timeout: 30_000,
    });
    expect(stdout + stderr).toBe('');
  });
});
