import { randomUUID } from 'node:crypto';
import {
  TTL_MS, RETENTION_THRESHOLD_BYTES, OWNER_BUDGET_BYTES, OWNER_BUDGET_FILES,
} from './temporary-artifact-service.mjs';

const ID = /^[A-Za-z0-9_-]{1,128}(?![\s\S])/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.(?:txt|md|json)(?![\s\S])/i;
const RESERVED = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])\./i;
const validVersion = value => typeof value === 'string' && value !== 'null' && /^[A-Za-z0-9._~+/=-]{1,1024}(?![\s\S])/.test(value);
const validDigest = value => typeof value === 'string' && /^[0-9a-f]{64}(?![\s\S])/.test(value);
const hasIdentity = row => validVersion(row.versionId) && validDigest(row.sha256);
const WRITE_MS = 2 * 60 * 1000;
const CLEANUP_MS = 30 * 1000;
const READ = { readPreference: 'primary', readConcern: { level: 'majority' } };
const WRITE = { writeConcern: { w: 'majority' } };
const validId = value => typeof value === 'string' && ID.test(value);
const status = (code, message) => Object.assign(new Error(message), { status: code });
const hidden = () => status(404, 'Workspace file not found');
const metadata = ({ id, workspaceId, filename, byteLength, expiresAt }) => (
  { id, workspaceId, filename, byteLength, expiresAt }
);

/**
 * EXPERIMENT ONLY. Adapter contract for a dedicated Mongo collection keyed by owner.
 * No driver dependency, connection, app route, object writes, or user data in this module.
 * The injected ownership check receives an authenticated owner ID, never a request-supplied actor.
 */
export function createMongoArtifactLedger({
  collection, isWorkspaceOwner, proveUploadStopped, now = Date.now, makeId = randomUUID,
}) {
  const identity = () => {
    const id = makeId();
    if (!validId(id)) throw new Error('Invalid generated ledger ID');
    return id;
  };

  async function authorize(actor, workspaceId) {
    if (!actor || actor.isSupportSession || !validId(actor.ownerId) || !validId(workspaceId) ||
        !await isWorkspaceOwner(actor.ownerId, workspaceId)) throw hidden();
    return actor.ownerId;
  }

  async function change(ownerId, mutate, { initialize = false } = {}) {
    if (!validId(ownerId)) throw hidden();
    for (let attempt = 0; attempt < 32; attempt++) {
      const ledger = await collection.findOne({ _id: ownerId }, READ);
      if (!ledger) {
        if (!initialize) return undefined;
        try { await collection.insertOne({ _id: ownerId, revision: 0, rows: [] }, WRITE); }
        catch (error) { if (error?.code !== 11000) throw error; }
        continue;
      }
      if (!Number.isSafeInteger(ledger.revision) || ledger.revision < 0 ||
          ledger.revision >= Number.MAX_SAFE_INTEGER || !Array.isArray(ledger.rows) ||
          ledger.rows.length > OWNER_BUDGET_FILES) throw new Error('Invalid artifact ledger');
      const result = mutate(ledger.rows, now());
      if (!result) return undefined;
      const { matchedCount } = await collection.updateOne(
        { _id: ownerId, revision: ledger.revision },
        { $set: { rows: result.rows }, $inc: { revision: 1 } }, WRITE,
      );
      if (matchedCount === 1) return result.value;
    }
    throw status(503, 'Artifact quota ledger busy; try again.');
  }

  const alter = (rows, id, fn) => {
    const row = rows.find(item => item.id === id);
    if (!row) return undefined;
    const next = fn(row);
    if (!next) return undefined;
    return { rows: rows.map(item => item.id === id ? next : item), value: next };
  };
  const ready = (row, workspaceId, at) => (
    row.workspaceId === workspaceId && row.state === 'ready' && hasIdentity(row) && row.expiresAt > at
  );

  return {
    async reserve(actor, workspaceId, input) {
      const ownerId = await authorize(actor, workspaceId);
      const { filename, byteLength } = input ?? {};
      if (typeof filename !== 'string' || !NAME.test(filename) || RESERVED.test(filename) ||
          !Number.isSafeInteger(byteLength) || byteLength <= 0) {
        throw status(400, 'Invalid artifact metadata');
      }
      if (byteLength >= RETENTION_THRESHOLD_BYTES) return { retention: 'download-only' };
      const id = identity();
      const writeToken = identity();
      const record = await change(ownerId, (rows, at) => {
        if (rows.length >= OWNER_BUDGET_FILES ||
            rows.reduce((total, item) => total + item.byteLength, 0) + byteLength > OWNER_BUDGET_BYTES) {
          throw status(429, 'Workspace file quota exceeded');
        }
        if (rows.some(item => item.id === id)) throw new Error('Artifact ID collision');
        const row = {
          id, workspaceId, filename, byteLength, state: 'pending', expiresAt: at + TTL_MS,
          objectKey: 'generated/' + ownerId + '/' + id + '/' + writeToken,
          writeToken, writeLeaseUntil: at + WRITE_MS, uploadFenced: false,
        };
        return { rows: [...rows, row], value: row };
      }, { initialize: true });
      // Upload credentials/keys are internal only. No upload URL or provider metadata is public.
      return {
        retention: 'temporary', artifact: metadata(record),
        internalUpload: { objectKey: record.objectKey, writeToken, leaseUntil: record.writeLeaseUntil },
      };
    },

    // Server calls only after verifying a private, write-once object and its integrity.
    async commitUpload(actor, workspaceId, id, writeToken, receipt) {
      const { objectKey, versionId, sha256, byteLength } = receipt ?? {};
      const ownerId = await authorize(actor, workspaceId);
      const row = await change(ownerId, (rows, at) => alter(rows, id, item =>
        item.workspaceId === workspaceId && item.state === 'pending' && item.writeToken === writeToken &&
        item.writeLeaseUntil > at && item.expiresAt > at && item.objectKey === objectKey &&
        validVersion(versionId) && validDigest(sha256) && item.byteLength === byteLength
          ? { ...item, state: 'ready', uploadFenced: true, versionId, sha256 }
          : undefined));
      if (!row) throw hidden();
      return metadata(row);
    },

    async list(actor, workspaceId) {
      const ownerId = await authorize(actor, workspaceId);
      const ledger = await collection.findOne({ _id: ownerId }, READ);
      const at = now();
      return (ledger?.rows ?? []).filter(row => ready(row, workspaceId, at)).map(metadata);
    },

    // Serving layer must repeat this check immediately before starting the private object stream.
    async findDownload(actor, workspaceId, id) {
      const ownerId = await authorize(actor, workspaceId);
      const ledger = await collection.findOne({ _id: ownerId }, READ);
      const row = ledger?.rows.find(item => item.id === id && ready(item, workspaceId, now()));
      if (!row) throw hidden();
      return { artifact: metadata(row), internalObjectKey: row.objectKey, versionId: row.versionId, sha256: row.sha256 };
    },

    async requestDelete(actor, workspaceId, id) {
      const ownerId = await authorize(actor, workspaceId);
      const row = await change(ownerId, (rows, at) => alter(rows, id, item =>
        ready(item, workspaceId, at) ? { ...item, state: 'deleting' } : undefined));
      if (!row) throw hidden();
    },

    // From here down: worker-internal calls only, never exposed as chat or HTTP tools.
    async markExpired(ownerId, id) {
      const row = await change(ownerId, (rows, at) => alter(rows, id, item =>
        ((item.state === 'ready' && item.expiresAt <= at) ||
         (item.state === 'pending' && item.writeLeaseUntil <= at))
          ? { ...item, state: 'deleting' }
          : undefined));
      return Boolean(row);
    },

    // A timed-out or ambiguously aborted upload is not proof that a provider cannot finish it.
    async confirmAbandonedUploadFenced(ownerId, id) {
      if (!validId(ownerId) || typeof proveUploadStopped !== 'function') return false;
      const snapshot = await collection.findOne({ _id: ownerId }, READ);
      const row = snapshot?.rows.find(item => item.id === id && item.state === 'deleting' && !item.uploadFenced);
      if (!row || !await proveUploadStopped({ objectKey: row.objectKey, writeToken: row.writeToken })) return false;
      return Boolean(await change(ownerId, rows => alter(rows, id, item =>
        item.state === 'deleting' && !item.uploadFenced && item.writeToken === row.writeToken
          ? { ...item, uploadFenced: true } : undefined)));
    },

    async claimCleanup(ownerId, id) {
      const cleanupToken = identity();
      const row = await change(ownerId, (rows, at) => alter(rows, id, item =>
        item.state === 'deleting' && item.uploadFenced && hasIdentity(item) && !(item.cleanupLeaseUntil > at)
          ? { ...item, cleanupToken, cleanupLeaseUntil: at + CLEANUP_MS }
          : undefined));
      return row ? { objectKey: row.objectKey, versionId: row.versionId, cleanupToken, expiresAt: row.cleanupLeaseUntil } : undefined;
    },

    // Only after object-store deletion is acknowledged or the key is confirmed absent.
    async completeCleanup(ownerId, id, cleanupToken) {
      return Boolean(await change(ownerId, (rows, at) => {
        const row = rows.find(item => item.id === id && item.state === 'deleting' &&
          hasIdentity(item) && item.cleanupToken === cleanupToken && item.cleanupLeaseUntil > at);
        return row ? { rows: rows.filter(item => item.id !== id), value: true } : undefined;
      }));
    },
  };
}