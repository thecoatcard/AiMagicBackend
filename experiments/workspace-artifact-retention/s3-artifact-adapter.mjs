import { createHash } from 'node:crypto';
import { RETENTION_THRESHOLD_BYTES } from './temporary-artifact-service.mjs';

const ID = '[A-Za-z0-9_-]{1,128}';
const KEY = new RegExp('^generated/' + ID + '/' + ID + '/' + ID + '(?![\\s\\S])');
const VERSION = /^[A-Za-z0-9._~+/=-]{1,1024}(?![\s\S])/;
const bounded = n => Number.isSafeInteger(n) && n > 0 && n < RETENTION_THRESHOLD_BYTES;
const goodVersion = value => typeof value === 'string' && value !== 'null' && VERSION.test(value);
const hash = value => createHash('sha256').update(value).digest('base64');
const failure = () => new Error('Private artifact storage operation not verified');

// Isolated AWS SDK v3 command adapter. Not wired to routes or the current ledger.
export function createS3ArtifactAdapter({ client, commands, bucket, bucketOwner, now = Date.now }) {
  if (typeof bucket !== 'string' || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9](?![\s\S])/.test(bucket) ||
      typeof bucketOwner !== 'string' || !/^[0-9]{12}(?![\s\S])/.test(bucketOwner)) throw failure();
  function request(objectKey, versionId) {
    if (typeof objectKey !== 'string' || !KEY.test(objectKey) ||
        (versionId !== undefined && !goodVersion(versionId))) throw failure();
    return { Bucket: bucket, ExpectedBucketOwner: bucketOwner, Key: objectKey,
      ...(versionId === undefined ? {} : { VersionId: versionId }) };
  }
  const send = (name, input) => client.send(new commands[name](input));
  return {
    async putVerifiedOnce({ objectKey, writeToken, leaseUntil, bytes, sha256 }) {
      const args = request(objectKey);
      if (typeof writeToken !== 'string' || objectKey.split('/')[3] !== writeToken ||
          !Number.isSafeInteger(leaseUntil) || now() >= leaseUntil || !(bytes instanceof Uint8Array) ||
          !bounded(bytes.byteLength)) throw failure();
      const body = Buffer.from(bytes);
      const checksum = hash(body);
      if (body.length === 0 || Buffer.from(checksum, 'base64').toString('hex') !== sha256) throw failure();
      const result = await send('PutObjectCommand', { ...args, Body: body, ContentLength: body.length,
        ContentType: 'application/octet-stream', CacheControl: 'private, no-store',
        ChecksumSHA256: checksum, IfNoneMatch: '*' });
      if (!goodVersion(result?.VersionId) || result?.ChecksumSHA256 !== checksum) throw failure();
      return { versionId: result.VersionId, sha256, byteLength: body.length };
    },

    async readBounded({ objectKey, versionId, maxBytes, sha256 }) {
      if (!goodVersion(versionId) || !bounded(maxBytes) || !/^[0-9a-f]{64}(?![\s\S])/.test(sha256)) throw failure();
      const result = await send('GetObjectCommand', { ...request(objectKey, versionId), ChecksumMode: 'ENABLED' });
      try {
        if (result.VersionId !== versionId || result.ContentLength !== maxBytes ||
            !result.Body?.[Symbol.asyncIterator]) throw failure();
        const chunks = [];
        let size = 0;
        for await (const part of result.Body) {
          if (!(part instanceof Uint8Array) || (size += part.byteLength) > maxBytes) throw failure();
          chunks.push(Buffer.from(part));
        }
        const bytes = Buffer.concat(chunks, size);
        if (size !== maxBytes || createHash('sha256').update(bytes).digest('hex') !== sha256) throw failure();
        return bytes;
      } finally {
        result.Body?.destroy?.();
      }
    },

    async deleteAndConfirmAbsent({ objectKey, versionId }) {
      if (!goodVersion(versionId)) throw failure();
      const args = request(objectKey, versionId);
      await send('DeleteObjectCommand', args);
      try { await send('HeadObjectCommand', args); }
      catch (error) {
        // HEAD errors have generic codes; a scoped 404 establishes absence of this exact version only.
        if (error?.$metadata?.httpStatusCode === 404) return { confirmedAbsent: true };
        throw error;
      }
      return { confirmedAbsent: false };
    },

    // S3 offers no proof that a timed-out PUT cannot still commit. Never release that quota here.
    async proveUploadStopped() { return false; },
  };
}
