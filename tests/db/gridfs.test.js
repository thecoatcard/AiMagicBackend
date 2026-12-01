import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockDb } = vi.hoisted(() => {
  return { mockDb: { collection: vi.fn() } };
});
vi.mock('../../src/db/client.js', () => ({
  getDb: vi.fn().mockResolvedValue(mockDb),
}));
vi.mock('mongodb', () => ({
  ObjectId: class ObjectId {
    constructor(value) { this.value = value; }
    toString() { return String(this.value); }
  },
  GridFSBucket: vi.fn().mockImplementation(function() {
    this.openUploadStream = vi.fn();
    this.openDownloadStream = vi.fn();
    this.delete = vi.fn();
  }),
}));

import { getToolsBucket } from '../../src/db/gridfs.js';
import { deleteGridFSFile, uploadGridFSPart } from '../../src/db/gridfs.js';
import { PassThrough, Readable } from 'node:stream';

describe('getToolsBucket()', () => {
  it('should return a bucket instance', async () => {
    const bucket = await getToolsBucket();
    expect(bucket).toBeDefined();
  });
});

describe('GridFS multipart uploads', () => {
  it('streams a file and returns the completed GridFS upload', async () => {
    const upload = new PassThrough();
    upload.id = 'file-id';
    const bucket = { openUploadStream: vi.fn(() => upload), delete: vi.fn() };
    const part = { filename: 'image.png', file: Readable.from(['file data']) };

    const result = await uploadGridFSPart(bucket, part, { contentType: 'image/png' });

    expect(result).toBe(upload);
    expect(bucket.openUploadStream).toHaveBeenCalledWith('image.png', { contentType: 'image/png' });
    expect(bucket.delete).not.toHaveBeenCalled();
  });

  it('cleans up a partial GridFS file after source failure or size truncation', async () => {
    const failedUpload = new PassThrough();
    failedUpload.id = 'failed-file';
    const bucket = { openUploadStream: vi.fn(() => failedUpload), delete: vi.fn().mockResolvedValue() };
    const source = new Readable({
      read() {
        this.push(Buffer.from('partial'));
        this.destroy(new Error('source failed'));
      },
    });

    await expect(uploadGridFSPart(bucket, { filename: 'broken.zip', file: source })).rejects.toThrow('source failed');
    expect(bucket.delete).toHaveBeenCalledWith('failed-file');

    const truncatedUpload = new PassThrough();
    truncatedUpload.id = 'truncated-file';
    bucket.openUploadStream.mockReturnValueOnce(truncatedUpload);
    await expect(uploadGridFSPart(bucket, {
      filename: 'large.zip',
      file: Object.assign(Readable.from(['file data']), { truncated: true }),
    })).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' });
    expect(bucket.delete).toHaveBeenCalledWith('truncated-file');
  });

  it('best-effort deletes only the requested file id', async () => {
    const bucket = { delete: vi.fn().mockRejectedValue(new Error('missing')) };
    await expect(deleteGridFSFile(bucket, 'old-file')).resolves.toBeUndefined();
    expect(bucket.delete.mock.calls[0][0].toString()).toBe('old-file');
  });
});
