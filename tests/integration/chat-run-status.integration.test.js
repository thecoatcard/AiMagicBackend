import { randomUUID } from 'node:crypto';
import { MongoClient, ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeToken } from './helpers/setup.js';
import { config } from '../../src/config.js';
import { createMongoChatRunState, RUN_TTL_MS } from '../../src/db/chatRunState.js';

import { getDb } from '../../src/db/client.js';

let db;
const port = Number(process.env.CHAT_RUN_TEST_MONGO_PORT);
const enabled = Number.isInteger(port) && port > 1024 && port <= 65535;
const priv = { userId: new ObjectId().toHexString(), workspaceId: 'private-web-chat-v1' };
const seed = (store, scope = priv) => store.create(scope, {
  idempotencyKey: randomUUID(), requestDigest: 'a'.repeat(64),
}).then((r) => r.receipt);
const endpoint = id => '/v1/chat/runs/' + id;
const token = (extras = {}) => makeToken({ email: 'user@test.com', client: 'web', ...extras });
const inject = (app, method, url, bearer, payload) => app.inject({
  method, url, headers: bearer ? { authorization: 'Bearer ' + bearer } : {}, payload,
});

it('has neither endpoint registered with the default flag off', async () => {
  const { buildServer } = await import('../../src/server.js');
  const app = buildServer();
  try {
    const id = randomUUID();
    expect((await inject(app, 'GET', endpoint(id))).statusCode).toBe(404);
    expect((await inject(app, 'POST', endpoint(id) + '/cancel')).statusCode).toBe(404);
  } finally { await app.close(); }
});

describe.skipIf(!enabled)('chat run HTTP routes with disposable Mongo 7', () => {
  let client, app, store;

  beforeAll(async () => {
    client = await new MongoClient('mongodb://127.0.0.1:' + port, { serverSelectionTimeoutMS: 5_000 }).connect();
    db = client.db('test_chat_run_http_' + randomUUID().replaceAll('-', ''));
    getDb.mockImplementation(async () => db);
    await db.collection('users').insertMany([
      { _id: new ObjectId(priv.userId), email: 'user@test.com', status: 'active' },
      { email: 'owner@test.com', status: 'active' },
    ]);
    store = createMongoChatRunState(db.collection('chat_runs'));
    config.chatRunStatusEnabled = true;
    const { buildServer } = await import('../../src/server.js');
    app = buildServer();
    await app.ready();
  });

  afterAll(async () => {
    delete config.chatRunStatusEnabled;
    await app?.close();
    await client?.close();
  });

  it('uses web-account authorization and returns only her workspace receipt without caching', async () => {
    const run = await seed(store);
    const response = await inject(app, 'GET', endpoint(run.runId), token());
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(run);
    expect(response.headers['cache-control']).toBe('private, no-store');
    const forgedOwner = token({ email: 'owner@test.com', role: 'owner' });
    expect((await inject(app, 'GET', endpoint(run.runId), forgedOwner)).statusCode).toBe(404);
    expect((await inject(app, 'POST', endpoint(run.runId) + '/cancel', forgedOwner)).statusCode).toBe(404);
    const otherWs = await seed(store, { ...priv, workspaceId: 'different' });
    expect((await inject(app, 'GET', endpoint(otherWs.runId), token())).statusCode).toBe(404);
  });

  it('blocks missing, forged, impersonated, wrong-client and query auth and rejects identity overrides', async () => {
    const url = endpoint((await seed(store)).runId);
    expect((await inject(app, 'GET', url)).statusCode).toBe(401);
    expect((await inject(app, 'GET', url, 'invalid')).statusCode).toBe(401);
    expect((await inject(app, 'GET', url, token({ impersonated: true, role: 'owner' }))).statusCode).toBe(403);
    expect((await inject(app, 'GET', url, token({ client: 'flow' }))).statusCode).toBe(403);
    expect((await inject(app, 'GET', url, token({ client: undefined }))).statusCode).toBe(403);
    expect((await inject(app, 'GET', url + '?token=test', token())).statusCode).toBe(400);
    expect((await inject(app, 'POST', url + '/cancel', token(), { userId: priv.userId })).statusCode).toBe(400);
    expect((await inject(app, 'GET', endpoint('invalid'), token())).statusCode).toBe(400);
    expect((await inject(app, 'HEAD', url, token())).statusCode).toBe(404);
    expect((await inject(app, 'POST', url, token())).statusCode).toBe(404);
    expect((await inject(app, 'POST', '/v1/chat/runs', token())).statusCode).toBe(404);
  });

  it('replays concurrent cancellation and does not clobber a worker terminal transition', async () => {
    const run = await seed(store);
    const url = endpoint(run.runId) + '/cancel';
    const responses = await Promise.all([1, 2, 3].map(() => inject(app, 'POST', url, token())));
    expect(responses.map((res) => res.statusCode)).toEqual([200, 200, 200]);
    expect(responses.map((res) => res.json().revision)).toEqual([1, 1, 1]);
    expect(responses[0].json().state).toBe('cancelled');
    const second = await seed(store);
    await store.transition(priv, second.runId, { command: 'start', expectedRevision: 0 });
    const [cancel, done] = await Promise.all([
      inject(app, 'POST', endpoint(second.runId) + '/cancel', token()),
      store.transition(priv, second.runId, { command: 'succeed', expectedRevision: 1 }),
    ]);
    const cancelled = cancel.statusCode === 200;
    expect(cancel.statusCode).toBe(cancelled ? 200 : 409);
    expect(done.outcome).toBe(cancelled ? 'conflict' : 'applied');
    expect((await store.get(priv, second.runId)).state).toBe(cancelled ? 'cancel_requested' : 'succeeded');
  });

  it('rejects expired cancellation and keeps missing scope indistinguishable', async () => {
    const old = createMongoChatRunState(db.collection('chat_runs'), { clock: () => Date.now() - RUN_TTL_MS - 3000 });
    const run = await seed(old);
    expect((await inject(app, 'POST', endpoint(run.runId) + '/cancel', token())).statusCode).toBe(410);
    expect((await inject(app, 'GET', endpoint(randomUUID()), token())).statusCode).toBe(404);
  });
});
