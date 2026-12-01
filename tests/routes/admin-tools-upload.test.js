import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import { Writable } from 'node:stream';

const { createTool, getToolsBucket, bucketDelete } = vi.hoisted(() => ({
  createTool: vi.fn(),
  getToolsBucket: vi.fn(),
  bucketDelete: vi.fn(),
}));

vi.mock('../../src/db/tools.js', () => ({
  createTool,
  getTool: vi.fn(), updateTool: vi.fn(), deleteTool: vi.fn(), toggleToolActive: vi.fn(),
}));
vi.mock('../../src/db/gridfs.js', () => ({
  getToolsBucket,
  deleteGridFSFile: async (bucket, id) => { try { await bucket.delete(id); } catch {} },
  uploadGridFSPart: async (bucket, part, options) => {
    const stream = bucket.openUploadStream(part.filename, options);
    const { pipeline } = await import('node:stream/promises');
    await pipeline(part.file, stream);
    return stream;
  },
}));
vi.mock('../../src/db/auditLog.js', () => ({ writeAuditLog: vi.fn() }));

const { adminToolsRoutes } = await import('../../src/routes/admin/tools.js');

describe('admin tool upload cleanup', () => {
  let app;
  let bucket;

  beforeEach(async () => {
    vi.clearAllMocks();
    const upload = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
    upload.id = 'uploaded-file-id';
    upload.length = 7;
    bucket = { openUploadStream: vi.fn(() => upload), delete: bucketDelete };
    getToolsBucket.mockResolvedValue(bucket);
    app = Fastify();
    app.addHook('preHandler', async request => { request.user = { email: 'owner@example.com' }; });
    await app.register(multipart, { limits: { files: 1, fileSize: 1024 } });
    await app.register(adminToolsRoutes);
  });

  afterEach(async () => app?.close());

  async function postZip() {
    const boundary = 'upload-boundary';
    const payload = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="name"', '', 'Uploaded Tool',
      `--${boundary}`,
      'Content-Disposition: form-data; name="description"', '', 'Tool description',
      `--${boundary}`,
      'Content-Disposition: form-data; name="file"; filename="tool.zip"',
      'Content-Type: application/zip', '', 'zipdata',
      `--${boundary}--`, '',
    ].join('\r\n');
    return app.inject({ method: 'POST', url: '/v1/admin/tools', headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, payload });
  }

  it('deletes an uploaded file when the database confirms a duplicate key', async () => {
    createTool.mockRejectedValueOnce(Object.assign(new Error('duplicate'), { code: 11000 }));

    const response = await postZip();

    expect(response.statusCode).toBe(409);
    expect(bucketDelete).toHaveBeenCalledWith('uploaded-file-id');
  });

  it('keeps the file when a database write failure may have committed', async () => {
    createTool.mockRejectedValueOnce(new Error('connection lost after write'));

    const response = await postZip();

    expect(response.statusCode).toBe(503);
    expect(bucketDelete).not.toHaveBeenCalled();
  });
});
