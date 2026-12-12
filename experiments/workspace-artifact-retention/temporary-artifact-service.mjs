import { randomUUID } from 'node:crypto';

export const TTL_MS = 24 * 60 * 60 * 1000;
export const RETENTION_THRESHOLD_BYTES = 5_000_000;
export const OWNER_BUDGET_BYTES = 20_000_000;
export const OWNER_BUDGET_FILES = 10;
const safeId = /^[A-Za-z0-9_-]{1,128}(?![\s\S])/;
const safeName = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const reserved = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
const extensions = Object.freeze({ text: 'txt', markdown: 'md', json: 'json' });
const hidden = () => Object.assign(new Error('Workspace file not found'), { status: 404 });
const quota = () => Object.assign(new Error('Workspace file quota exceeded'), { status: 429 });
const invalid = () => Object.assign(new Error('Invalid file metadata or contents'), { status: 400 });

function visibleRecord(record) {
  const { id, workspaceId, filename, byteLength, expiresAt } = record;
  return { id, workspaceId, filename, byteLength, expiresAt };
}

/**
 * Synthetic in-process repository; reserve() is atomic only in this one JS process.
 * A production repository must replace it with durable transactional pre-reservation and marking.
 * The repository does not store bytes and never trusts a caller-supplied object key.
 */
export class InMemoryMetadataRepository {
  #rows = new Map();
  reserve(record) {
    const ownerRows = [...this.#rows.values()].filter(row => row.ownerId === record.ownerId);
    if (ownerRows.length >= OWNER_BUDGET_FILES ||
        ownerRows.reduce((size, row) => size + row.byteLength, 0) + record.byteLength > OWNER_BUDGET_BYTES) {
      return false;
    }
    if (this.#rows.has(record.id)) throw new Error('Artifact ID collision');
    this.#rows.set(record.id, { ...record, state: 'pending' });
    return true;
  }
  get(id) { return this.#rows.get(id); }
  byWorkspace(ownerId, workspaceId) {
    return [...this.#rows.values()].filter(row => row.ownerId === ownerId && row.workspaceId === workspaceId);
  }
  ready(record, now) {
    const row = this.#rows.get(record.id);
    if (row?.state !== 'pending' || row.expiresAt <= now) return false;
    row.state = 'ready';
    return true;
  }
  tombstone(id) {
    const row = this.#rows.get(id);
    if (row) row.state = 'deleting';
    return row;
  }
  listForCleanup(now) {
    // A live in-process put may still finish. Its own failure/expiry path cleans it.
    return [...this.#rows.values()].filter(row => row.state === 'deleting' || row.state === 'ready' && row.expiresAt <= now);
  }
  removeTombstone(id) {
    if (this.#rows.get(id)?.state === 'deleting') this.#rows.delete(id);
  }
}

/**
 * Synthetic byte adapter only. Production uses private object storage with
 * write-once keys, lifecycle defaults, integrity metadata and idempotent delete.
 */
export class InMemoryObjectStore {
  #blobs = new Map();
  async put(key, bytes) { this.#blobs.set(key, Buffer.from(bytes)); }
  async get(key) {
    const bytes = this.#blobs.get(key);
    return bytes ? Buffer.from(bytes) : undefined;
  }
  async delete(key) { this.#blobs.delete(key); }
}

export function createTemporaryArtifactService({
  repository, objects, isWorkspaceOwner, now = Date.now, makeId = randomUUID,
}) {
  async function authorize(actor, workspaceId) {
    if (!actor || actor.isSupportSession || typeof actor.ownerId !== 'string' || !safeId.test(actor.ownerId) ||
        typeof workspaceId !== 'string' || !safeId.test(workspaceId) ||
        !await isWorkspaceOwner(actor.ownerId, workspaceId)) throw hidden();
    return actor.ownerId;
  }

  function current(id, ownerId, workspaceId) {
    const row = typeof id === 'string' && safeId.test(id) ? repository.get(id) : undefined;
    if (!row || row.state !== 'ready' || row.ownerId !== ownerId || row.workspaceId !== workspaceId ||
        row.expiresAt <= now()) throw hidden();
    return row;
  }

  async function removeBytes(row) {
    try {
      await objects.delete(row.objectKey);
      repository.removeTombstone(row.id);
    } catch {
      // Retain tombstone and quota until byte cleanup can be retried.
    }
  }

  return {
    async create(actor, workspaceId, input) {
      const ownerId = await authorize(actor, workspaceId);
      if (!input || typeof input !== 'object') throw invalid();
      const { name, format, bytes } = input;
      if (typeof name !== 'string' || name !== name.trim() || !safeName.test(name) || reserved.test(name) ||
          typeof format !== 'string' || !Object.hasOwn(extensions, format) || !Buffer.isBuffer(bytes) || bytes.length === 0) throw invalid();
      // Unretained streams are a separate response path. Never call put/reserve for this outcome.
      if (bytes.length >= RETENTION_THRESHOLD_BYTES) return { retention: 'download-only' };
      const data = Buffer.from(bytes);
      let raw;
      try { raw = new TextDecoder('utf-8', { fatal: true }).decode(data); } catch { throw invalid(); }
      if (!raw.trim()) throw invalid();
      if (format === 'json') {
        try { JSON.parse(raw); } catch { throw invalid(); }
      }
      const id = makeId();
      if (typeof id !== 'string' || !safeId.test(id)) throw Error('Invalid generated artifact ID');
      const row = {
        id, ownerId, workspaceId, filename: name + '.' + extensions[format], byteLength: data.length,
        expiresAt: now() + TTL_MS, objectKey: 'generated/' + id,
      };
      if (!repository.reserve(row)) throw quota();
      try {
        await objects.put(row.objectKey, data);
        if (!repository.ready(row, now())) throw hidden();
        return { retention: 'temporary', artifact: visibleRecord(row) };
      } catch (error) {
        repository.tombstone(row.id);
        await removeBytes(row);
        throw error;
      }
    },

    async list(actor, workspaceId) {
      const ownerId = await authorize(actor, workspaceId);
      const at = now();
      return repository.byWorkspace(ownerId, workspaceId)
        .filter(row => row.state === 'ready' && row.expiresAt > at).map(visibleRecord);
    },

    async download(actor, workspaceId, id) {
      const ownerId = await authorize(actor, workspaceId);
      const row = current(id, ownerId, workspaceId);
      const bytes = await objects.get(row.objectKey);
      // A file can expire or be removed while bytes are read.
      current(id, ownerId, workspaceId);
      if (!bytes || bytes.length !== row.byteLength) throw hidden();
      return { bytes, headers: {
        'content-type': 'application/octet-stream',
        'content-disposition': 'attachment; filename="' + row.filename + '"',
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
      } };
    },

    async delete(actor, workspaceId, id) {
      const ownerId = await authorize(actor, workspaceId);
      const row = current(id, ownerId, workspaceId);
      repository.tombstone(row.id);
      await removeBytes(row);
    },

    async sweepExpired() {
      const rows = repository.listForCleanup(now());
      for (const row of rows) repository.tombstone(row.id);
      await Promise.all(rows.map(removeBytes));
    },
  };
}