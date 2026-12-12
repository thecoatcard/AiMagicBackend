import { ObjectId } from 'mongodb';

export const PROJECT_SCOPE_LIMIT = 16;
export const PROJECT_DISPLAY_NAME_BYTES = 120;
export const PROJECT_SCOPE_COLLECTION = 'private_project_workspace_scopes';
const PROJECT_ID = /^[a-f0-9]{24}$/;

export function projectWorkspaceOwnerKey(accountId) {
  // Only pass the canonical MongoDB users._id returned by a verified
  // account lookup. Never pass an email, route parameter, or client hint.
  if (!(accountId instanceof ObjectId)) return null;
  const key = accountId.toHexString();
  return PROJECT_ID.test(key) ? key : null;
}

function validProjectId(value) {
  return typeof value === 'string' && PROJECT_ID.test(value);
}

export function normalizeProjectDisplayName(value) {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  return name && Buffer.byteLength(name, 'utf8') <= PROJECT_DISPLAY_NAME_BYTES &&
    !/[\p{Cc}\p{Cs}\u202A-\u202E\u2066-\u2069]/u.test(name) ? name : null;
}

function validSlot(value) {
  return Number.isInteger(value) && value >= 0 && value < PROJECT_SCOPE_LIMIT;
}

/** Experimental internal reader; deliberately not registered in the application. */
export function createPrivateProjectScopeReader(collection) {
  return {
    async authorize({ accountId, workspaceId } = {}) {
      const owner_id = projectWorkspaceOwnerKey(accountId);
      if (!owner_id || !validProjectId(workspaceId)) return null;

      // Do not fetch by workspace ID alone, even to distinguish archived or
      // missing projects. This is the owner membership decision.
      const row = await collection.findOne(
        { owner_id, workspace_id: workspaceId, status: 'active',
          slot: { $gte: 0, $lt: PROJECT_SCOPE_LIMIT } },
        { projection: { _id: 0, owner_id: 1, workspace_id: 1, status: 1, slot: 1 } },
      );
      if (row?.owner_id !== owner_id || row.status !== 'active' ||
          row.workspace_id !== workspaceId || !validSlot(row.slot)) return null;
      return Object.freeze({ ownerId: owner_id, workspaceId });
    },

    async list({ accountId } = {}) {
      const owner_id = projectWorkspaceOwnerKey(accountId);
      if (!owner_id) return [];
      const rows = await collection.find(
        { owner_id, status: 'active', slot: { $gte: 0, $lt: PROJECT_SCOPE_LIMIT } },
        { projection: { _id: 0, owner_id: 1, workspace_id: 1, status: 1, slot: 1, display_name: 1 } },
      ).sort({ slot: 1, workspace_id: 1 }).limit(PROJECT_SCOPE_LIMIT).toArray();

      const slots = new Set();
      const projects = new Map();
      for (const row of rows.slice(0, PROJECT_SCOPE_LIMIT)) {
        if (row?.owner_id !== owner_id || row.status !== 'active' ||
            !validSlot(row.slot) || !validProjectId(row.workspace_id)) continue;
        if (slots.has(row.slot) || projects.has(row.workspace_id)) continue;
        const displayName = normalizeProjectDisplayName(row.display_name);
        if (!displayName || displayName !== row.display_name) continue;
        slots.add(row.slot);
        projects.set(row.workspace_id, Object.freeze({ workspaceId: row.workspace_id, displayName }));
      }
      return [...projects.values()];
    },
  };
}
