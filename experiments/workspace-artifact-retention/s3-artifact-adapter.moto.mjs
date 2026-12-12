// Opt-in Moto 5.1.19 wire-level experiment. Synthetic loopback only; not an SDK substitute.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { createS3ArtifactAdapter } from './s3-artifact-adapter.mjs';

const port = Number(process.env.ARTIFACT_S3_FIXTURE_PORT);
const access = process.env.ARTIFACT_S3_FIXTURE_ACCESS;
const secret = process.env.ARTIFACT_S3_FIXTURE_SECRET;
if (!Number.isInteger(port) || port < 1024 || port > 65535 ||
  !/^fixture[a-f0-9]{16}$/.test(access ?? '') || !/^fixture[a-f0-9]{32}$/.test(secret ?? '')) {
  throw new Error('Start a disposable loopback fixture and supply only synthetic fixture credentials');
}
const bucket = 'fixture-' + randomBytes(8).toString('hex');
const curl = process.platform === 'win32' ? 'curl.exe' : 'curl';
const hash = (input, encoding = 'hex') => createHash('sha256').update(input).digest(encoding);
const ownerId = '6c0000000000000000000001';
const objectKey = 'generated/' + ownerId + '/fixture-file/fixture-token';
function wire(method, path, { headers = {}, bytes, auth = true } = {}) {
  const body = bytes ?? Buffer.alloc(0);
  const args = ['-q', '--noproxy', '*', '--silent', '--show-error', '--max-time', '10', '--include',
    '--http1.1', '--request', method];
  if (method === 'HEAD') args.push('--head');
  if (auth) args.push('--aws-sigv4', 'aws:amz:us-east-1:s3', '--user', access + ':' + secret,
    '--header', 'x-amz-content-sha256: ' + hash(body));
  if (bytes !== undefined && !headers['content-type']) headers['content-type'] = 'application/octet-stream';
  for (const [key, value] of Object.entries(headers)) args.push('--header', key + ': ' + value);
  if (bytes !== undefined) args.push('--header', 'Expect:', '--data-binary', '@-');
  args.push('http://127.0.0.1:' + port + path);
  const result = spawnSync(curl, args, { input: body, maxBuffer: 128_000, windowsHide: true });
  if (result.error || result.status !== 0) throw new Error('Loopback fixture transport failed');
  const end = result.stdout.indexOf('\r\n\r\n');
  const [statusLine, ...lines] = result.stdout.subarray(0, end).toString('utf8').split('\r\n');
  const responseHeaders = Object.fromEntries(lines.map(line => {
    const i = line.indexOf(':');
    return [line.slice(0, i).toLowerCase(), line.slice(i+1).trim()];
  }));
  return { status: Number(statusLine.split(' ')[1]), headers: responseHeaders, body: result.stdout.subarray(end + 4) };
}
const names = { PutObjectCommand: 'PUT', GetObjectCommand: 'GET', HeadObjectCommand: 'HEAD', DeleteObjectCommand: 'DELETE' };
const commands = Object.fromEntries(Object.entries(names).map(([name, method]) => [
  name, class { constructor(input) { Object.assign(this, { method, input }); } },
]));
const client = { async send({ method, input }) {
  assert.equal(input.Bucket, bucket);
  assert.equal(input.Key, objectKey);
  assert.equal(input.ExpectedBucketOwner, '123456789012'); // AWS ownership feature not supported by this emulation.
  const path = '/' + bucket + '/' + objectKey +
    (input.VersionId ? '?versionId=' + encodeURIComponent(input.VersionId) : '');
  const headers = {};
  if (input.ChecksumSHA256) {
    headers['x-amz-checksum-sha256'] = input.ChecksumSHA256;
    headers['x-amz-sdk-checksum-algorithm'] = 'SHA256';
  }
  if (input.IfNoneMatch) headers['if-none-match'] = input.IfNoneMatch;
  if (input.ChecksumMode) headers['x-amz-checksum-mode'] = input.ChecksumMode;
  const response = wire(method, path, { headers, bytes: input.Body });
  if (response.status >= 300) throw Object.assign(new Error('Fixture storage rejected request'), {
    $metadata: { httpStatusCode: response.status },
  });
  if (method === 'GET') console.log('Fixture GET versionMatches=' + (response.headers['x-amz-version-id'] === input.VersionId) + ' contentLength=' + response.headers['content-length'] + ' bytes=' + response.body.length);
  if (method === 'PUT') console.log('Fixture PUT returned version=' + Boolean(response.headers['x-amz-version-id']) + ' checksum=' + Boolean(response.headers['x-amz-checksum-sha256']));
  return { VersionId: response.headers['x-amz-version-id'],
    ChecksumSHA256: response.headers['x-amz-checksum-sha256'],
    ContentLength: Number(response.headers['content-length']), Body: Readable.from([response.body]) };
}};
assert.equal(wire('PUT', '/' + bucket).status, 200);
const versionConfig = Buffer.from('<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Status>Enabled</Status></VersioningConfiguration>');
assert.equal(wire('PUT', '/' + bucket + '?versioning', {
  bytes: versionConfig, headers: { 'content-type': 'application/xml', 'content-md5': createHash('md5').update(versionConfig).digest('base64') },
}).status, 200);
const adapter = createS3ArtifactAdapter({ client, commands, bucket, bucketOwner: '123456789012' });
const bytes = Buffer.from('v1 synthetic file');
const write = { objectKey, writeToken: 'fixture-token', leaseUntil: Date.now() + 30_000, bytes, sha256: hash(bytes) };
const first = await adapter.putVerifiedOnce(write);
await assert.rejects(adapter.putVerifiedOnce(write), { $metadata: { httpStatusCode: 412 } });
const path = '/' + bucket + '/' + objectKey;
assert.equal(wire('GET', path, { auth: false }).status, 403);
assert.equal(wire('GET', path + '?versionId=' + encodeURIComponent(first.versionId), { auth: false }).status, 403);
const newBytes = Buffer.from('v2 synthetic file');
const newer = wire('PUT', path, { bytes: newBytes, headers: { 'x-amz-checksum-sha256': hash(newBytes, 'base64') } });
assert.equal(newer.status, 200);
const versionId = newer.headers['x-amz-version-id'];
assert.notEqual(versionId, first.versionId);
const older = { objectKey, versionId: first.versionId, maxBytes: bytes.length, sha256: hash(bytes) };
const rawOld = wire('GET', path + '?versionId=' + encodeURIComponent(first.versionId));
assert.equal(rawOld.status, 200);
assert.equal(hash(rawOld.body), hash(bytes));
assert.deepEqual(await adapter.readBounded(older), bytes);
assert.deepEqual(await adapter.deleteAndConfirmAbsent(older), { confirmedAbsent: true });
await assert.rejects(adapter.readBounded(older), { $metadata: { httpStatusCode: 404 } });
const rawNew = wire('GET', path + '?versionId=' + encodeURIComponent(versionId));
assert.equal(rawNew.status, 200);
assert.equal(hash(rawNew.body), hash(newBytes));
assert.deepEqual(await adapter.readBounded({ objectKey, versionId, maxBytes: newBytes.length, sha256: hash(newBytes) }), newBytes);
assert.deepEqual(wire('GET', path).body, newBytes);
assert.equal(await adapter.proveUploadStopped(), false);
console.log('PASS: Moto 5.1.19 conditional-create, anonymous denial, bounded exact-version checksum read, exact-version delete and newer version survival');

if (process.env.ARTIFACT_FIXTURE_PORT) {
  const { createMongoArtifactLedger } = await import('./mongo-artifact-ledger.mjs');
  const { createPrivateArtifactStorage } = await import('./private-artifact-storage.mjs');
  const { createExactAccountIdResolver, registerPrivateArtifactDownload } = await import('./private-artifact-download.mjs');
  const { MongoClient, ObjectId } = await import(process.env.ARTIFACT_FIXTURE_DRIVER || 'mongodb');
  const { default: Fastify } = await import(process.env.ARTIFACT_FIXTURE_FASTIFY || 'fastify');
  const ledgerPort = Number(process.env.ARTIFACT_FIXTURE_PORT);
  const db = process.env.ARTIFACT_FIXTURE_DB;
  if (!Number.isInteger(ledgerPort) || ledgerPort < 1024 || ledgerPort > 65535 ||
      !/^artifact_fixture_[a-f0-9]{32}$/.test(db ?? '')) throw new Error('Use disposable Mongo only');
  const mongo = new MongoClient('mongodb://127.0.0.1:' + ledgerPort +
    '/?directConnection=true&replicaSet=artifact_fixture', { serverSelectionTimeoutMS: 5000 });
  const app = Fastify();
  let closeAuthInfra = async () => {};
  try {
    const hello = await mongo.db('admin').command({ hello: 1 });
    assert.equal(hello.setName, 'artifact_fixture');
    const collection = mongo.db(db).collection('ledger');
    assert.equal(await collection.countDocuments({}), 0);
    const users = mongo.db(db).collection('users');
    const { insertedId } = await users.insertOne({ _id:new ObjectId(ownerId),email:'alice@example.invalid',status:'active' });
    const exactAccount = createExactAccountIdResolver(users);
    assert.equal(await exactAccount('alice@example.invalid'), insertedId.toHexString());
    assert.equal(await exactAccount('Alice@example.invalid'), null);
    const ids = ['fixture-file', 'fixture-token'];
    let clock = 0;
    const ledger = createMongoArtifactLedger({ collection, now: () => clock, makeId: () => ids.shift(),
      isWorkspaceOwner: (owner, workspace) => owner === ownerId && workspace === 'fixture-scope' });
    const actor = { ownerId };
    const reserved = await ledger.reserve(actor,'fixture-scope',{filename:'fixture.md',byteLength:newBytes.length});
    assert.equal(reserved.internalUpload.objectKey, objectKey);
    const ready = await ledger.commitUpload(actor, 'fixture-scope', reserved.artifact.id,
      reserved.internalUpload.writeToken, { objectKey, versionId, sha256: hash(newBytes), byteLength: newBytes.length });
    const storage = createPrivateArtifactStorage({ ledger, objectStore: adapter, now: () => clock });
    app.decorateRequest('user', null);
    let aliceBearer = 'fixture-alice';
    let bobBearer = 'fixture-bob';
    let legacyBearer;
    let installBearer;
    let supportBearer;
    let failedExchangeStatus;
    let revokeWeb;
    let webAuth = async request => {
      const alice = request.headers.authorization === 'Bearer fixture-alice';
      request.user = { email: alice ? 'alice@example.invalid' : 'bob@example.invalid',
        sessionClient:'web', sessionId:'fixture-session' };
    };
    await registerPrivateArtifactDownload(app, { enabled:true, now: () => clock, storage,
      authenticate: (request, reply) => webAuth(request, reply),
      resolveAccountId: exactAccount,
      async resolvePrivateWorkspaceId() { return 'fixture-scope'; },
    });
    if (process.env.ARTIFACT_FIXTURE_REDIS_PORT) {
      const redisPort = Number(process.env.ARTIFACT_FIXTURE_REDIS_PORT);
      if (!Number.isInteger(redisPort) || redisPort < 1024 || redisPort > 65535) throw new Error('Use disposable Redis only');
      for (const key of Object.keys(process.env)) if (key.startsWith('REDIS_URL')) delete process.env[key];
      process.env.MONGODB_URI = 'mongodb://127.0.0.1:' + ledgerPort + '/?directConnection=true&replicaSet=artifact_fixture';
      process.env.MONGODB_NAME = db;
      process.env.REDIS_URL = 'redis://127.0.0.1:' + redisPort;
      process.env.JWT_SECRET = randomBytes(32).toString('hex');
      process.env.WEB_BFF_SHARED_SECRET = randomBytes(32).toString('hex');
      process.env.AUTH_CACHE_TTL_MS = '0';
      process.env.FRONTEND_URL = 'http://127.0.0.1:3000';
      process.env.OWNER_EMAIL = 'owner@example.invalid';
      const { getRedis } = await import('../../src/redis/client.js');
      const { closeDb } = await import('../../src/db/client.js');
      closeAuthInfra = async () => { getRedis().disconnect(); await closeDb(); };
      const { authenticate } = await import('../../src/auth/middleware.js');
      const { createSession, validateSession } = await import('../../src/auth/session.js');
      const { authRoutes } = await import('../../src/routes/auth.js');
      const { createInstallationSession } = await import('../../src/auth/v2Session.js');
      const { revokeInstallation } = await import('../../src/db/installations.js');
      const { createSupportGrant, exchangeSupportGrant } = await import('../../src/auth/supportImpersonation.js');
      await users.insertMany([
        { email:'bob@example.invalid',status:'active',role:'user',plan:'free' },
        { email:'owner@example.invalid',status:'active',role:'owner',plan:'free' },
      ]);
      // Exercise both the actual BFF-protected exchange and actual bearer middleware.
      await app.register(authRoutes);
      const mintWeb = async email => {
        const legacy = await createSession(email, 'user', 'free', 'web');
        const request = { method:'POST', url:'/auth/v2/web/session', payload:{ version:'fixture' },
          headers:{ authorization:'Bearer '+legacy.token } };
        if (email === 'alice@example.invalid') {
          legacyBearer = legacy.token;
          failedExchangeStatus = (await app.inject(request)).statusCode;
        }
        const r = await app.inject({ ...request, headers:{ ...request.headers,
          'x-web-bff-secret':process.env.WEB_BFF_SHARED_SECRET } });
        assert.equal(r.statusCode, 200);
        const token = r.json().access_token;
        assert.equal(typeof token, 'string');
        return token;
      };
      aliceBearer = await mintWeb('alice@example.invalid');
      bobBearer = await mintWeb('bob@example.invalid');
      const ownerSession = await createSession('owner@example.invalid', 'owner', 'free');
      const ownerId = (await validateSession(ownerSession.token)).sessionId;
      const origin = process.env.FRONTEND_URL;
      const tabNonce = 'fixture-tab';
      const grant = await createSupportGrant({ actorEmail:'owner@example.invalid', actorSessionId:ownerId,
        targetEmail:'alice@example.invalid', tabNonce, origin });
      supportBearer = (await exchangeSupportGrant({ grant:grant.grant, tabNonce, origin })).token;
      installBearer = (await createInstallationSession({ accountEmail:'alice@example.invalid',role:'user',
        product:'flow',platform:'windows',version:'fixture' })).accessToken;
      const webInstallation = await mongo.db(db).collection('installations').findOne({
        account_email:'alice@example.invalid', product:'web',
      });
      revokeWeb = async () => {
        assert.ok(webInstallation?.installation_id);
        await revokeInstallation(webInstallation.installation_id, 'fixture-test');
      };
      webAuth = authenticate;
    }

    const url = '/v1/workspace-artifacts/' + ready.id + '/download';
    const headers = { authorization:'Bearer '+aliceBearer };
    const r = await app.inject({ url, headers });
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.rawPayload, newBytes);
    assert.equal(r.headers['content-disposition'],'attachment; filename="fixture.md"');
    assert.equal((await app.inject({url,headers:{authorization:'Bearer '+bobBearer}})).statusCode,404);
    if (process.env.ARTIFACT_FIXTURE_REDIS_PORT) {
      assert.equal(failedExchangeStatus, 503);
      assert.equal((await app.inject({url,headers:{authorization:'Bearer '+legacyBearer}})).statusCode, 200);
      assert.equal((await app.inject({url,headers:{authorization:'Bearer '+installBearer}})).statusCode, 403);
      assert.equal((await app.inject({url,headers:{authorization:'Bearer '+supportBearer}})).statusCode, 403);
      assert.equal((await app.inject({url,headers:{authorization:'Bearer invalid'}})).statusCode, 401);
      assert.equal((await app.inject({url:url+'?token='+aliceBearer})).statusCode, 401);
    }
    clock = ready.expiresAt;
    assert.equal((await app.inject({url,headers})).statusCode,404);
    if (revokeWeb) {
      clock = 0;
      await revokeWeb();
      assert.equal((await app.inject({url,headers})).statusCode,401);
      console.log('PASS: actual BFF exchange and web-v2 auth, existing legacy web, support/installation rejection and revoked-session denial');
    }
    console.log('PASS: exact workspace download route served private Moto version through real Mongo ledger, then denied other owner and expiry');
  } finally {
    await app.close();
    await closeAuthInfra();
    await mongo.close();
  }
}
