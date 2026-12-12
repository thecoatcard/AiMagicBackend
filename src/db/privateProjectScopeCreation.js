import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  PROJECT_SCOPE_COLLECTION,
  PROJECT_SCOPE_LIMIT,
  normalizeProjectDisplayName,
  projectWorkspaceOwnerKey,
} from './privateProjectScopes.js';

const validator = {
  $jsonSchema: {
    bsonType: 'object',
    additionalProperties: false,
    required: ['_id', 'owner_id', 'workspace_id', 'status', 'slot', 'display_name'],
    properties: {
      _id: { bsonType: 'objectId' },
      owner_id: { bsonType: 'string', pattern: '^[a-f0-9]{24}$' },
      workspace_id: { bsonType: 'string', pattern: '^[a-f0-9]{24}$' },
      status: { enum: ['active', 'archived'] },
      slot: { bsonType: 'int', minimum: 0, maximum: PROJECT_SCOPE_LIMIT - 1 },
      display_name: { bsonType: 'string', minLength: 1, maxLength: 120 },
    },
  },
};

export class ProjectScopeCreationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ProjectScopeCreationError';
    this.code = code;
  }
}

function duplicate(error, keys) {
  return error?.code === 11000 && isDeepStrictEqual(error.keyPattern, keys);
}

/**
 * Review-only, explicit setup. No caller or application startup invokes this.
 * Do not repair an existing incompatible collection: fail before any insert.
 */
export async function preparePrivateProjectScopeCreation(db) {
  const name = PROJECT_SCOPE_COLLECTION;
  const describe = () => db.listCollections({ name }, { nameOnly: false }).next();
  let entry = await describe();
  if (!entry) {
    try {
      await db.createCollection(name, { validator, validationLevel: 'strict', validationAction: 'error' });
    } catch (error) {
      if (error?.code !== 48) throw error; // Another setup may have created it.
    }
    entry = await describe();
  }
  const options = entry?.options ?? {};
  if (entry?.type !== 'collection' ||
      !isDeepStrictEqual(options.validator, validator) ||
      (options.validationLevel ?? 'strict') !== 'strict' ||
      (options.validationAction ?? 'error') !== 'error' ||
      (options.collation && options.collation.locale !== 'simple')) {
    throw new ProjectScopeCreationError('INCOMPATIBLE_COLLECTION', 'Project workspace storage has an incompatible schema');
  }

  const collection = db.collection(name);
  await collection.createIndex({ workspace_id: 1 }, { name: 'private_project_workspace_id', unique: true });
  await collection.createIndex({ owner_id: 1, slot: 1 }, { name: 'private_project_owner_slot', unique: true });
  await collection.createIndex(
    { owner_id: 1, status: 1, slot: 1, workspace_id: 1 },
    { name: 'private_project_owner_selection' },
  );

  const indexes = await collection.listIndexes().toArray();
  for (const [name, key] of [
    ['private_project_workspace_id', { workspace_id: 1 }],
    ['private_project_owner_slot', { owner_id: 1, slot: 1 }],
  ]) {
    const index = indexes.find(row => row.name === name);
    if (!index?.unique || !isDeepStrictEqual(index.key, key) || index.sparse ||
        index.partialFilterExpression || (index.collation && index.collation.locale !== 'simple')) {
      throw new ProjectScopeCreationError('INCOMPATIBLE_COLLECTION', 'Project workspace indexes are incompatible');
    }
  }

  return Object.freeze({
    async create(input) {
      const owner_id = projectWorkspaceOwnerKey(input?.accountId);
      const display_name = normalizeProjectDisplayName(input?.displayName);
      if (!owner_id) throw new ProjectScopeCreationError('INVALID_OWNER', 'A verified account is required');
      if (!display_name) throw new ProjectScopeCreationError('INVALID_NAME', 'Enter a workspace name of 1 to 120 UTF-8 bytes');

      // Read occupied slots for efficiency only; exclusive DB uniqueness,
      // including archived rows, remains the hard cap under concurrent writes.
      const slots = await collection.find({ owner_id }, { projection: { _id: 0, slot: 1 } })
        .limit(PROJECT_SCOPE_LIMIT).toArray();
      const occupied = new Set(slots.map(row => row.slot));
      for (let slot = 0; slot < PROJECT_SCOPE_LIMIT; slot++) {
        if (occupied.has(slot)) continue;
        for (let attempt = 0; attempt < 3; attempt++) {
          const workspace_id = randomBytes(12).toString('hex');
          try {
            await collection.insertOne({ owner_id, workspace_id, status: 'active', slot, display_name });
            return Object.freeze({ workspaceId: workspace_id, displayName: display_name });
          } catch (error) {
            if (duplicate(error, { owner_id: 1, slot: 1 })) break;
            if (!duplicate(error, { workspace_id: 1 }) || attempt === 2) throw error;
          }
        }
      }
      throw new ProjectScopeCreationError('PROJECT_LIMIT', 'This account has reached the private workspace limit');
    },
  });
}
