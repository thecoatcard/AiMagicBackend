import assert from 'node:assert/strict';
import test from 'node:test';
import { createExactAccountIdResolver, registerPrivateArtifactDownload } from './private-artifact-download.mjs';

const { default: Fastify } = await import(process.env.ARTIFACT_FIXTURE_FASTIFY || 'fastify');
const path = '/v1/workspace-artifacts/example/download';
const auth = { authorization: 'Bearer synthetic' };
const metadata = { id: 'example', workspaceId: 'scope-one', filename: 'file.md', expiresAt: 10, byteLength: 2 };
const web = { sessionClient: 'web', sessionId: 'fresh-session', email: 'fixture@example.invalid' };
async function fixture(override = {}) {
  const app = Fastify();
  app.decorateRequest('user', null);
  const called = [];
  const options = {
    enabled: true, now: () => 0,
    async authenticate(request) { called.push('auth'); request.user = web; },
    async resolveAccountId(email) {
      called.push('account'); assert.equal(email, web.email); return 'owner-one';
    },
    async resolvePrivateWorkspaceId(id) {
      called.push('scope'); assert.equal(id, 'owner-one'); return 'scope-one';
    },
    storage: { async download(actor, workspace, id) {
      called.push('download');
      assert.deepEqual(actor, { ownerId: 'owner-one' });
      assert.equal(workspace, 'scope-one'); assert.equal(id, 'example');
      return { artifact: metadata, bytes: Buffer.from('ok') };
    } },
    ...override,
  };
  await registerPrivateArtifactDownload(app, options);
  return { app, called };
}

test('default off and string flags register nothing, missing injected dependencies fail closed', async () => {
  const app = Fastify();
  for (const options of [undefined, { enabled: 'true' }, { enabled: false }]) {
    assert.equal(await registerPrivateArtifactDownload(app, options), false);
  }
  await assert.rejects(registerPrivateArtifactDownload(app, { enabled: true }), /dependencies unavailable/);
  assert.equal((await app.inject(path)).statusCode, 404);
  await app.close();
});

test('only normal web Bearer may download via server-owned scope; packet is private and attachment only', async t => {
  const { app, called } = await fixture();
  t.after(() => app.close());
  for (const url of [path, path + '?token=synthetic', path + '?workspaceId=fake']) {
    assert.equal((await app.inject({ url, headers: url === path ? {} : auth })).statusCode, 401);
  }
  assert.deepEqual(called, []);
  const r = await app.inject({ url: path, headers: { ...auth, 'x-workspace-id': 'untrusted' } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers['cache-control'], 'private, no-store');
  assert.equal(r.headers['content-disposition'], 'attachment; filename="file.md"');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.equal(r.headers['content-type'], 'application/octet-stream');
  assert.equal(r.headers.location, undefined);
  assert.equal(r.body, 'ok');
  assert.deepEqual(called, ['auth','account','scope','download']);
  for (const [method, url] of [['HEAD',path],['POST',path],['GET','/v1/workspace-artifacts']]) {
    assert.equal((await app.inject({method,url,headers:auth})).statusCode, 404);
  }
});

test('support, install and legacy sessions fail before lookup', async t => {
  for (const user of [{ ...web, impersonated: true }, { ...web, sessionClient: 'admin-mobile' },
    { ...web, sessionClient: null }, { ...web, sessionVersion: 'v2' },
    { ...web, sessionVersion: 'v2', product: 'flow', installationId: 'device' },
    { ...web, sessionVersion: 'v2', product: 'web', installationId: 'device', supportSession: true }]) {
    const { app, called } = await fixture({ async authenticate(request) { request.user = user; } });
    t.after(() => app.close());
    assert.equal((await app.inject({url:path,headers:auth})).statusCode, 403);
    assert.deepEqual(called, []);
  }
});

test('invalid storage results and expiry return 404 without exposing bytes; unknown failures are generic', async t => {
  for (const artifact of [{ ...metadata, filename:'bad.html' }, { ...metadata, filename:'bad.md\r\n' },
    { ...metadata, expiresAt:0 }, { ...metadata, workspaceId:'another' }, { ...metadata, byteLength:8 }]) {
    const { app } = await fixture({ storage: { async download() { return {artifact,bytes:Buffer.from('private-fixture')}; } } });
    t.after(() => app.close());
    const r = await app.inject({url:path,headers:auth});
    assert.equal(r.statusCode, 404);
    assert.doesNotMatch(r.body, /private-fixture/);
  }
  for (const [status, code] of [[404,404],[503,503]]) {
    const {app} = await fixture({ storage: { async download() { throw Object.assign(new Error('internal URI'),{status}); } } });
    t.after(() => app.close());
    const r = await app.inject({url:path,headers:auth});
    assert.equal(r.statusCode,code);
    assert.doesNotMatch(r.body,/internal URI/);
  }
});
