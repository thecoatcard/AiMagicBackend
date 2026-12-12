import { randomUUID } from 'node:crypto';

export const MEMORY_TTL_MS = 24 * 60 * 60 * 1_000;
export const MEMORY_NOTE_BYTES = 1_024;
export const MEMORY_ACTIVE_SLOTS = 32;
const OWNER = /^[0-9a-f]{24}$/;
const WORKSPACE = /^(?:default|[0-9a-f]{24})$/;
const NOTE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class WorkspaceMemoryError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export async function ensureWorkspaceMemoryIndexes(collection) {
  await collection.createIndex({ expires_at: 1 }, { name: 'workspace_memory_expires', expireAfterSeconds: 0 });
  await collection.createIndex({ owner_id: 1, workspace_id: 1, note_id: 1 }, { name: 'workspace_memory_scoped_note', unique: true });
}

function scope({ ownerId, workspaceId }) {
  // Values must be obtained AFTER server-side owner and workspace authorization.
  if (typeof ownerId !== 'string' || !OWNER.test(ownerId) ||
      typeof workspaceId !== 'string' || !WORKSPACE.test(workspaceId)) {
    throw new WorkspaceMemoryError('INVALID_MEMORY_SCOPE', 'Invalid workspace scope');
  }
  return { owner_id: ownerId, workspace_id: workspaceId };
}

function noteText(raw) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > MEMORY_NOTE_BYTES || !raw.trim()) {
    throw new WorkspaceMemoryError('INVALID_MEMORY_NOTE', 'Enter a note of 1 to 1024 UTF-8 bytes');
  }
  return raw.trim();
}

function validatedNoteId(value) {
  if (typeof value !== 'string' || !NOTE.test(value)) {
    throw new WorkspaceMemoryError('INVALID_MEMORY_ID', 'Invalid note ID');
  }
  return value;
}

function publicNote(doc) {
  if (!doc) return null;
  return {
    id: doc.note_id,
    text: doc.text,
    createdAt: doc.created_at.toISOString(),
    updatedAt: doc.updated_at.toISOString(),
    expiresAt: doc.expires_at.toISOString(),
  };
}

export function createWorkspaceMemoryStore(collection, { clock = () => new Date() } = {}) {
  const filter = (workspace, id, now) => ({
    ...scope(workspace),
    ...(id === undefined ? {} : { note_id: validatedNoteId(id) }),
    expires_at: { $gt: now },
  });

  return {
    async list(workspace) {
      const rows = await collection.find(filter(workspace, undefined, clock()))
        .sort({ updated_at: -1, note_id: 1 }).limit(MEMORY_ACTIVE_SLOTS).toArray();
      return rows.map(publicNote);
    },

    async create(workspace, input) {
      const ownerScope = scope(workspace);
      const text = noteText(input);
      const now = clock();
      const doc = {
        ...ownerScope, note_id: randomUUID(), text,
        created_at: now, updated_at: now, expires_at: new Date(now.getTime() + MEMORY_TTL_MS),
      };
      // Fixed primary-key slots enforce a true owner-wide cap under races,
      // including across workspaces. Only an expired slot may be replaced.
      // Prefer a free slot without requiring TTL cleanup to have run already.
      const occupied = await collection.find(
        { owner_id: ownerScope.owner_id, expires_at: { $gt: now } },
        { projection: { _id: 1 } },
      ).limit(MEMORY_ACTIVE_SLOTS).toArray();
      const used = new Set(occupied.map(item => item._id));
      for (let slot = 0; slot < MEMORY_ACTIVE_SLOTS; slot++) {
        const _id = ownerScope.owner_id + ':' + slot;
        if (used.has(_id)) continue;
        try {
          await collection.replaceOne(
            { _id, owner_id: ownerScope.owner_id, expires_at: { $lte: now } },
            { _id, ...doc },
            { upsert: true },
          );
          return publicNote(doc);
        } catch (error) {
          // An active row acquired this slot concurrently; never overwrite it.
          if (error?.code !== 11000 || error?.keyPattern?._id !== 1) throw error;
        }
      }
      throw new WorkspaceMemoryError('MEMORY_LIMIT', 'Workspace memory is full; delete a note or wait for one to expire');
    },

    async update(workspace, id, input) {
      const text = noteText(input);
      const now = clock();
      const doc = await collection.findOneAndUpdate(
        filter(workspace, validatedNoteId(id), now),
        { $set: { text, updated_at: now } },
        { returnDocument: 'after' },
      );
      return publicNote(doc);
    },

    async remove(workspace, id) {
      const result = await collection.deleteOne(filter(workspace, validatedNoteId(id), clock()));
      return result.deletedCount === 1;
    },
  };
}
