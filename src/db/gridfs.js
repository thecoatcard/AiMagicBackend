import { GridFSBucket, ObjectId } from 'mongodb';
import { pipeline } from 'node:stream/promises';
import { getDb } from './client.js';

let _bucket = null;

/**
 * Get or initialize the GridFS bucket for tools.
 */
export async function getToolsBucket() {
  if (_bucket) return _bucket;
  
  const db = await getDb();
  _bucket = new GridFSBucket(db, {
    bucketName: 'tools_files',
  });
  
  return _bucket;
}

/** Upload a multipart file and remove any partial GridFS object on stream failure. */
export async function uploadGridFSPart(bucket, part, options = {}, { signal, keepOnFailure = false } = {}) {
  const uploadStream = options.id ? bucket.openUploadStreamWithId(options.id, part.filename, options)
    : bucket.openUploadStream(part.filename, options);
  try {
    await pipeline(part.file, uploadStream, { signal });
    if (part.file.truncated) {
      const error = new Error('Uploaded file exceeded the configured size limit');
      error.code = 'FILE_TOO_LARGE';
      throw error;
    }
    return uploadStream;
  } catch (error) {
    if (!keepOnFailure) {
      try { await bucket.delete(uploadStream.id); } catch { /* no reference was persisted */ }
    }
    throw error;
  }
}

/** Best-effort deletion for files known to have no durable reference. */
export async function deleteGridFSFile(bucket, fileId) {
  if (!fileId) return;
  try {
    const id = fileId instanceof ObjectId ? fileId : new ObjectId(fileId);
    await bucket.delete(id);
  } catch { /* cleanup is best effort */ }
}
