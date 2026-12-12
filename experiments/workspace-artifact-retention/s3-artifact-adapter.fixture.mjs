import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createS3ArtifactAdapter } from './s3-artifact-adapter.mjs';

function setup(handle) {
  const base = { Bucket: 'fixture-private', ExpectedBucketOwner: '123456789012', Key: 'generated/owner/file/token' };
  const calls = [];
  const commands = Object.fromEntries(['PutObject','GetObject','DeleteObject','HeadObject'].map(name => [
    name + 'Command', class { constructor(input) { this.name = name; this.input = input; } },
  ]));
  const client = { async send({ name, input }) {
    calls.push(name);
    for (const [key, value] of Object.entries(base)) assert.equal(input[key], value);
    return handle(name, input);
  } };
  const bytes = Buffer.from('ok');
  const digest = createHash('sha256').update(bytes).digest();
  const adapter = createS3ArtifactAdapter({ client, commands, bucket: base.Bucket, bucketOwner: base.ExpectedBucketOwner, now: () => 1 });
  const part = { objectKey: base.Key, versionId: 'identified-version' };
  return { adapter, calls, part, digest,
    upload: { ...part, writeToken: 'token', leaseUntil: 2, bytes, sha256: digest.toString('hex') },
    read: { ...part, maxBytes: bytes.length, sha256: digest.toString('hex') } };
}

test('create only with checksum, no public ACL or generic content type setting, versioned receipt required', async () => {
  const { adapter, upload, digest } = setup((name, input) => {
    assert.equal(name, 'PutObject');
    assert.equal(input.IfNoneMatch, '*');
    assert.equal(input.ChecksumSHA256, digest.toString('base64'));
    assert.equal(input.ContentType, 'application/octet-stream');
    assert.equal(input.CacheControl, 'private, no-store');
    assert.equal(input.ACL, undefined);
    return { VersionId: 'identified-version', ChecksumSHA256: input.ChecksumSHA256 };
  });
  assert.deepEqual(await adapter.putVerifiedOnce(upload), { versionId: 'identified-version', byteLength: 2, sha256: upload.sha256 });
  const bad = setup((_name, input) => ({ VersionId: 'null', ChecksumSHA256: input.ChecksumSHA256 }));
  await assert.rejects(bad.adapter.putVerifiedOnce(bad.upload), /not verified/);
});

test('path, mismatched or stale write token, oversized payload and unversioned reads never reach provider', async () => {
  const { adapter, upload, read, calls } = setup(() => assert.fail('Unexpected request'));
  for (const input of [
    { ...upload, objectKey: 'generated/owner/../token' }, { ...upload, objectKey: 'generated/owner/file/token\n' },
    { ...upload, writeToken: 'wrong' }, { ...upload, leaseUntil: 1 },
    { ...upload, bytes: new Uint8Array(5_000_000) },
  ]) await assert.rejects(adapter.putVerifiedOnce(input), /not verified/);
  await assert.rejects(adapter.readBounded({ ...read, versionId: undefined }), /not verified/);
  assert.deepEqual(calls, []);
});

test('read exact version, enforce actual stream bound and checksum independently', async () => {
  for (const [data, succeeds] of [['ok', true], ['bad', false], ['no', false]]) {
    const { adapter, read } = setup((_name, input) => {
      assert.equal(input.VersionId, 'identified-version');
      return { VersionId: input.VersionId, ContentLength: 2, Body: Readable.from([Buffer.from(data)]) };
    });
    if (succeeds) assert.equal((await adapter.readBounded(read)).toString(), 'ok');
    else await assert.rejects(adapter.readBounded(read), /not verified/);
  }
});

test('exact version deletion confirms only a scoped 404; authorization errors fail and abandoned PUT not fenced', async () => {
  for (const [status, expected] of [[404, true], [200, false], [403, null]]) {
    const { adapter, calls, part } = setup((name, input) => {
      assert.equal(input.VersionId, 'identified-version');
      if (name === 'HeadObject' && status !== 200) throw Object.assign(new Error('Fixture status'), { $metadata: { httpStatusCode: status } });
      return {};
    });
    if (expected === null) await assert.rejects(adapter.deleteAndConfirmAbsent(part), /Fixture status/);
    else assert.deepEqual(await adapter.deleteAndConfirmAbsent(part), { confirmedAbsent: expected });
    assert.deepEqual(calls, ['DeleteObject', 'HeadObject']);
    assert.equal(await adapter.proveUploadStopped(), false);
  }
});
