import { getDb } from './client.js';
import { ObjectId } from 'mongodb';

export async function ensureToolsIndexes() {
  const db = await getDb();
  const col = db.collection('tools');
  await Promise.all([
    col.createIndex({ name: 1 }, { unique: true }),
    col.createIndex({ is_active: 1 }),
    col.createIndex({ tags: 1 }),
    col.createIndex({ created_at: -1 }),
  ]);
}

function serialize(doc) {
  if (!doc) return null;
  const { _id, ...rest } = doc;
  return { 
    id: _id.toString(), 
    ...rest,
    file_id: doc.file_id ? doc.file_id.toString() : null 
  };
}

/**
 * Create a new tool.
 * @param {object} data
 * @param {string} data.name
 * @param {string} data.description
 * @param {string|null} data.icon         — base64 data URL or external image URL
 * @param {'zip'|'external'} data.type
 * @param {string|null} [data.file_id]    — GridFS file ID (zip type)
 * @param {string|null} [data.file_name]  — original filename (zip type)
 * @param {number|null} [data.file_size]  — bytes (zip type)
 * @param {string|null} [data.external_url] — download URL (external type)
 * @param {string|null} [data.version]
 * @param {string[]}    [data.tags]
 * @param {string}      data.created_by
 */
export async function createTool(data) {
  const db = await getDb();
  const doc = {
    name:         data.name,
    description:  data.description,
    icon:         data.icon ?? null,
    type:         data.type,
    file_id:      data.file_id      ? new ObjectId(data.file_id) : null,
    file_name:    data.file_name    ?? null,
    file_size:    data.file_size    ?? null,
    external_url: data.external_url ?? null,
    version:      data.version      ?? null,
    tags:         data.tags         ?? [],
    download_count: 0,
    is_active:    true,
    created_by:   data.created_by,
    created_at:   new Date(),
    updated_at:   new Date(),
  };
  const result = await db.collection('tools').insertOne(doc);
  return serialize({ ...doc, _id: result.insertedId });
}

function toolStorageError(cause, write = false) {
  if (write && cause?.code === 11000) return Object.assign(new Error('A tool with that name already exists', { cause }), {
    statusCode: 409, code: 'DUPLICATE_NAME',
  });
  return Object.assign(new Error('Tool data is temporarily unavailable. Please try again shortly.', { cause }), {
    statusCode: 503, code: 'TOOL_STORAGE_UNAVAILABLE',
  });
}

function validToolId(id) {
  return typeof id === 'string' && /^[a-f0-9]{24}$/i.test(id);
}

export async function getTool(id) {
  if (!validToolId(id)) return null;
  try {
    const db = await getDb();
    const doc = await db.collection('tools').findOne({ _id: new ObjectId(id) });
    return serialize(doc);
  } catch (err) {
    throw toolStorageError(err);
  }
}

export async function listTools({ activeOnly = false, limit = 50, skip = 0, tag } = {}) {
  const db = await getDb();
  const filter = {};
  if (activeOnly) filter.is_active = true;
  if (tag) filter.tags = tag;

  const [items, total] = await Promise.all([
    db.collection('tools')
      .find(filter)
      .sort({ created_at: -1 })
      .skip(skip)
      .limit(limit)
      .toArray(),
    db.collection('tools').countDocuments(filter),
  ]);
  return { total, items: items.map(serialize) };
}

/**
 * Update mutable fields of a tool.
 */
export async function updateTool(id, updates) {
  if (!validToolId(id)) return null;
  if (updates.file_id && !ObjectId.isValid(updates.file_id)) {
    throw Object.assign(new Error('Invalid tool file ID'), { statusCode: 400, code: 'INVALID_FILE_ID' });
  }
  try {
    const db = await getDb();
    const $set = { updated_at: new Date() };
    const allowed = ['name', 'description', 'icon', 'external_url', 'file_id', 'file_name', 'file_size', 'version', 'tags'];
    for (const key of allowed) {
      if (key in updates) {
        if (key === 'file_id' && updates[key]) {
          $set[key] = new ObjectId(updates[key]);
        } else {
          $set[key] = updates[key];
        }
      }
    }
    const result = await db.collection('tools').findOneAndUpdate(
      { _id: new ObjectId(id) },
      { $set },
      { returnDocument: 'after' },
    );
    return serialize(result);
  } catch (err) {
    throw toolStorageError(err, true);
  }
}

export async function toggleToolActive(id) {
  if (!validToolId(id)) return null;
  try {
    const db = await getDb();
    // Use aggregation pipeline update to atomically toggle is_active without TOCTOU race
    const result = await db.collection('tools').findOneAndUpdate(
      { _id: new ObjectId(id) },
      [
        { $set: { is_active: { $not: '$is_active' }, updated_at: new Date() } },
      ],
      { returnDocument: 'after' },
    );
    return serialize(result);
  } catch (err) {
    throw toolStorageError(err, true);
  }
}

export async function deleteTool(id) {
  if (!validToolId(id)) return false;
  let doc;
  try {
    const db = await getDb();
    doc = await db.collection('tools').findOneAndDelete({ _id: new ObjectId(id) });
  } catch (err) {
    throw toolStorageError(err, true);
  }
  if (!doc) return false;

  if (doc.file_id) {
    try {
      const { getToolsBucket } = await import('./gridfs.js');
      await (await getToolsBucket()).delete(doc.file_id);
    } catch {
      console.warn('[Tools] Could not clean up the file for deleted tool', id);
    }
  }
  return true;
}

/**
 * Atomically increment download_count and return new count.
 */
export async function incrementDownloadCount(id, kind = 'archive') {
  if (!validToolId(id)) return null;
  const counter = kind === 'redirect' ? 'redirect_count' : 'download_count';
  const db = await getDb();
  const result = await db.collection('tools').findOneAndUpdate(
    { _id: new ObjectId(id) },
    { $inc: { [counter]: 1 } },
    { returnDocument: 'after', projection: { [counter]: 1 } },
  );
  return result?.[counter] ?? null;
}
