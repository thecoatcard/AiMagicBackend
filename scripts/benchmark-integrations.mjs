// node scripts/benchmark-integrations.mjs <disposable mongo port> <disposable redis port> [--serve | --flow-live [--two-credentials | --quota-check]]
// Dedicated loopback fixtures only. Redis keys remain in DB 2 until the fixture is removed.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { mock } from 'node:test';
import { Pool } from 'undici';

const [mongo, redis, mode] = process.argv.slice(2);
const flowLive = mode === '--flow-live';
const serve = mode === '--serve' || flowLive;
for (const port of [mongo, redis]) assert.match(port ?? '', /^\d{1,5}$/, 'Supply both fixture ports');
const id = randomUUID();
const dbName = 'bench_' + id;
// Do not load local accounts, keys, failover endpoints or email settings.
for (const key of Object.keys(process.env)) if (key.startsWith('REDIS_URL_')) delete process.env[key];
Object.assign(process.env, {
  DOTENV_CONFIG_PATH: import.meta.filename + '.no-env', NODE_ENV: 'test',
  MONGODB_URI: 'mongodb://127.0.0.1:' + mongo, MONGODB_NAME: dbName,
  REDIS_URL: 'redis://127.0.0.1:' + redis + '/2', REDIS_URLS: '', HIVEMIND_REDIS_URL: '',
  JWT_SECRET: randomUUID(), GATEWAY_HTTP_ENABLED: 'true', GATEWAY_LIVE_ENABLED: String(flowLive),
  GATEWAY_FAST_PATH: 'off', GATEWAY_SHARED_POOL_MODE: 'off', LEGACY_CREDENTIAL_MODE: 'plaintext',
  DEVELOPER_API_ENABLED: 'false', FRONTEND_URL: 'http://127.0.0.1:1', GEMINI_KEYS: '',
  EMAIL_API_SECRET: randomUUID(), COMPOSIO_API_KEY: '', OWNER_EMAIL: '', AUTH_CACHE_TTL_MS: '15000',
  CREDENTIAL_KMS_ACTIVE_KEY_ID: 'fixture', CREDENTIAL_KMS_ACTIVE_KEY_BASE64: randomBytes(32).toString('base64'),
  CREDENTIAL_KMS_PREVIOUS_KEYS_JSON: '{}', WEB_BFF_SHARED_SECRET: randomUUID(),
});

// Replace just the provider transport. Keep serialization, key leasing, quota,
// durable writes, routing, actual HTTP and both stream parsers in the sample.
mock.method(Pool.prototype, 'request', async ({ path, body }) => {
  const vector = { values: Array(768).fill(0.1) };
  const input = JSON.parse(body);
  const part = input.generationConfig?.responseModalities?.includes('AUDIO')
    ? { inlineData: { data: 'AAAAAA==', mimeType: 'audio/L16;rate=24000' } }
    : { text: flowLive && JSON.stringify(input).includes('transcript>') ? 'The quick brown fox.' : serve ? 'pong' : 'fixture reply' };
  const data = path.includes(':batchEmbedContents') ? { embeddings: input.requests.map(() => vector) }
    : path.includes(':embedContent') ? { embedding: vector }
    : { candidates: [{ content: { parts: [part] }, finishReason: 'STOP' }],
        usageMetadata: { totalTokenCount: 9, promptTokenCount: 6, candidatesTokenCount: 3 } };
  const json = JSON.stringify(data);
  const response = Readable.from([Buffer.from(path.includes(':stream') ? 'data: ' + json + '\n\n' : json)]);
  response.json = async () => JSON.parse(json);
  return { statusCode: 200, body: response };
});

const { buildServer } = await import('../src/server.js');
const { getDb, closeDb } = await import('../src/db/client.js');
const { getRedis } = await import('../src/redis/client.js');
const { ensureUserIndexes, getOrCreateUser } = await import('../src/db/users.js');
const { ensureInstallationIndexes } = await import('../src/db/installations.js');
const { ensureRefreshTokenIndexes } = await import('../src/db/refreshTokens.js');
const { ensureGatewayExecutionIndexes } = await import('../src/gateway/executionIndexes.js');
const { createEncryptedCredential } = await import('../src/db/credentials.js');
const { createSession } = await import('../src/auth/session.js');
const { createInstallationSession } = await import('../src/auth/v2Session.js');
const { addKey } = await import('../src/redis/keyPool.js');
const { flushGatewayReleases } = await import('../src/gateway/executeGatewayRequest.js');
const { closeQueue } = await import('../src/queue/index.js');
const db = await getDb();
const app = buildServer(flowLive ? { gateway: await (await import('./flow-live-fixture.mjs')).flowFixture() } : {});
app.log.level = 'silent';
try {
  await Promise.all([ensureUserIndexes(), ensureInstallationIndexes(), ensureRefreshTokenIndexes(),
    ensureGatewayExecutionIndexes()]);
  const benchmarkCredential = await createEncryptedCredential({ material: 'fixture-provider', scope: { products: ['web', 'flow', 'interview', 'dictation'] } });
  if (flowLive && (process.argv.includes('--two-credentials') || process.argv.includes('--quota-check'))) {
    await createEncryptedCredential({ material: 'fixture-cleanup', scope: { products: ['flow'] } });
    if (process.argv.includes('--quota-check')) {
      // Let the third admission reach quota checks even when the first two credentials are leased.
      await createEncryptedCredential({ material: 'fixture-admission', scope: { products: ['flow'] } });
    }
  }
  await addKey('fixture-provider');
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  const tokens = {};
  for (const product of ['extension', 'coatcard', 'admin-mobile', 'web', 'flow', 'interview', 'dictation']) {
    const email = product + '-' + id + '@example.test';
    await getOrCreateUser(email);
    const role = product === 'admin-mobile' ? 'admin' : 'user';
    await db.collection('users').updateOne({ email }, { $set: {
      role, 'limits.max_requests_per_min': 1000, 'limits.max_requests_per_day': 1000,
    } });
    tokens[product] = ['extension', 'coatcard', 'admin-mobile'].includes(product)
      ? (await createSession(email, role, 'free', product)).token
      : (await createInstallationSession({ accountEmail: email, role, product, version: '1',
          platform: product === 'web' ? 'web' : 'windows' })).accessToken;
  }
  // The live and text profiles share a quota window. Isolate scenarios so a previous
  // scenario cannot make a later "cleanup" sample silently measure a quota refusal.
  if (flowLive) {
    for (const name of ['light', 'preFinal', 'raw', 'interrupted', 'buffered', 'replayTrials', 'bufferTrials']) {
      const accountEmail = 'flow-' + name.toLowerCase() + '-' + id + '@example.test';
      await getOrCreateUser(accountEmail);
      tokens[name] = (await createInstallationSession({
        accountEmail, role: 'user', product: 'flow', version: '1', platform: 'windows',
      })).accessToken;
    }
  }
  if (serve) await serveClients(base, tokens);
  else await benchmark(base, tokens, benchmarkCredential.credential_id);
} finally {
  await app.close();
  await flushGatewayReleases();
  await closeQueue();
  if (db.databaseName === dbName) await db.dropDatabase();
  await closeDb();
  await getRedis().quit();
  mock.restoreAll();
}

// The clients run in separate processes. Keep synthetic credentials in a
// private temporary folder and intercept the email callback inside this process.
async function serveClients(base, tokens) {
  const dir = await mkdtemp(join(tmpdir(), 'aimagic-fixture-'));
  const mailbox = join(dir, 'otp.json');
  const fixture = join(dir, 'clients.json');
  const codes = Object.create(null);
  let pending = Promise.resolve();
  mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'http://127.0.0.1:1/api/email/send');
    const { template, to, data } = JSON.parse(options.body);
    if (template === 'otp') {
      codes[to] = data.otp;
      pending = pending.then(() => writeFile(mailbox, JSON.stringify(codes), { mode: 0o600 }));
      await pending;
    }
    return Response.json({ ok: true });
  });
  await writeFile(mailbox, '{}', { mode: 0o600 });
  await writeFile(fixture, JSON.stringify({ base, tokens, mailbox, id, bff: process.env.WEB_BFF_SHARED_SECRET, flowLive }),
    { mode: 0o600 });
  console.log(JSON.stringify({ base, fixture, mailbox }));
  await new Promise(resolve => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
    setTimeout(resolve, 30 * 60 * 1000).unref();
  });
  await pending;
  await Promise.all([unlink(fixture), unlink(mailbox)]);
  await rmdir(dir);
}

async function benchmark(base, tokens, credentialId) {
  const { makeWebUsageHistory, assertWebUsagePage, WEB_USAGE_PAGE_SIZE } = await import('./benchmark-web-usage-fixture.mjs');
  const email = 'extension-' + id + '@example.test';
  const rows = Array.from({ length: 10000 }, (_, i) => ({
    user_email: email, created_at: new Date(Date.now() - i * 60000),
    latency_ms: i % 100, model: 'model-' + (i % 3), status: i % 4 ? 'success' : 'error', retries: i % 2,
  }));
  await db.collection('requests').insertMany(rows);
  await db.collection('gateway_usage_events').insertMany(rows.map((row, i) => ({
    occurred_at: new Date(Date.now() - i * 3600000), product: 'web', account_email: email,
    operation: 'web_chat', status: 'SUCCEEDED',
  })));
  const webUsage = makeWebUsageHistory({ accountEmail: 'web-' + id + '@example.test', credentialId });
  await db.collection('gateway_usage_events').insertMany(webUsage);
  const webFirstPath = '/v1/ai/usage/events?limit=' + WEB_USAGE_PAGE_SIZE;
  const firstPage = await fetch(base + webFirstPath, {
    headers: { authorization: 'Bearer ' + tokens.web }, signal: AbortSignal.timeout(15000),
  });
  assert.equal(firstPage.status, 200, 'Benchmark usage first page is unavailable');
  const cursor = assertWebUsagePage(await firstPage.json(), webUsage, 0);
  const webSecondPath = webFirstPath + '&cursor=' + encodeURIComponent(cursor);

  const text = { text: 'hello' };
  const cases = [
    ['/health'], ['/health/deep'], ['/auth/me'], ['/v1/users/me'], ['/v1/quota'],
    ['/v1/usage'], ['/v1/usage/services'], ['/v1/users', 'admin-mobile'],
    ['/v1/ai/status', 'flow'], ['/v1/ai/models', 'interview'],
    ['/v1/ai/usage?from=2026-10-01T00:00:00Z&to=2026-10-02T00:00:00Z', 'dictation'],
    [webFirstPath, 'web'],
    [webSecondPath, 'web'],
    ['/v1/generate', 'coatcard', { parts: [text] }, /fixture reply/],
    ['/v1/generate/stream', 'extension', { prompt: 'hello' }, /fixture reply/],
    ['/v1/embeddings', 'coatcard', { text: ['hello', 'world'] }, /embeddings/],
    ['/v1/ai/generate', 'flow', { operation: 'flow_cleanup', model: 'text_fast', input: text }, /fixture reply/],
    ['/v1/ai/stream', 'interview', { operation: 'interview_chat', model: 'text_fast', input: text }, /event: completed/],
    ['/v1/ai/embed', 'web', { operation: 'web_embed', model: 'embed_default', input: { texts: ['hello','world'] } }, /embeddings/],
    ['/v1/ai/speak', 'dictation', { operation: 'dictation_speak', model: 'tts_default', input: text }, /audio\/wav/],
  ];
  for (const [path, product = 'extension', body, expected] of cases) {
    const times = [];
    const sampleCount = 40;
    for (let i = -5; i < sampleCount; i++) {
      const options = {
        headers: { authorization: 'Bearer ' + tokens[product], ...(body && {
          'content-type': 'application/json', 'idempotency-key': randomUUID(),
        }) },
        method: body ? 'POST' : 'GET', body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
      };
      const start = performance.now();
      const res = await fetch(base + path, options);
      const result = await res.text();
      if (i >= 0) times.push(performance.now() - start);
      assert.equal(res.status, 200, path + ' ' + result.slice(0, 200));
      if (expected) assert.match(result, expected, path);
      if (path === webFirstPath || path === webSecondPath) {
        assertWebUsagePage(JSON.parse(result), webUsage, path === webFirstPath ? 0 : WEB_USAGE_PAGE_SIZE);
      }
      if (path === '/v1/usage') {
        const usage = JSON.parse(result);
        assert.deepEqual(usage.overall, { total_requests: 10000, total_retries: 5000, avg_latency_ms: 50, max_latency_ms: 99 });
        assert.deepEqual(usage.by_status, { success: 7500, error: 2500 });
        assert.equal(usage.by_model.reduce((n, m) => n + m.requests, 0), rows.length);
      }
      if (path === '/v1/usage/services') assert.equal(JSON.parse(result).total_requests_window, rows.length + 720);
      await flushGatewayReleases();
    }
    times.sort((a, b) => a - b);
    const percentile = p => +times[Math.ceil(times.length * p) - 1].toFixed(2);
    console.log(JSON.stringify({ path, product, n: times.length, p50: percentile(.5), p95: percentile(.95) }));
  }
}
