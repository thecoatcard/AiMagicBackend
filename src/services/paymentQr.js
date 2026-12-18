import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { ObjectId } from 'mongodb';

export const MAX_PAYMENT_QR_BYTES = 8 * 1024 * 1024;
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function withinUploads(root, file) {
  const relative = path.relative(root, file);
  if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) {
    throw Object.assign(new Error('QR path is outside uploads'), { code: 'QR_PATH_FORBIDDEN' });
  }
}

function imageType(body) {
  if (body.subarray(0, PNG.length).equals(PNG)) return 'image/png';
  if (body[0] === 255 && body[1] === 216 && body[2] === 255) return 'image/jpeg';
  if (body.length >= 12 && body.toString('latin1', 0, 4) === 'RIFF' && body.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

async function checkedImage(stream, expectedBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += bytes.length;
    if (total > expectedBytes || total > MAX_PAYMENT_QR_BYTES) return null;
    chunks.push(bytes);
  }
  if (total !== expectedBytes) return null;
  const body = Buffer.concat(chunks, total);
  const mime = imageType(body);
  return mime ? { body, mime } : null;
}

const validSize = size => Number.isSafeInteger(size) && size > 0 && size <= MAX_PAYMENT_QR_BYTES;

export async function readPaymentQrFromGrid(bucket, value) {
  if (typeof value !== 'string' || !ObjectId.isValid(value)) return null;
  const id = new ObjectId(value);
  const file = await bucket.find({ _id: id }).limit(1).next();
  if (!file || !validSize(file.length) || (file.metadata?.type && file.metadata.type !== 'payment_qr')) return null;
  return checkedImage(bucket.openDownloadStream(id), file.length);
}

export async function readPaymentQrFromDisk(value) {
  const root = path.resolve('uploads');
  const candidate = path.resolve(value);
  withinUploads(root, candidate);
  const [actualRoot, file] = await Promise.all([realpath(root), realpath(candidate)]);
  withinUploads(actualRoot, file);
  const info = await stat(file);
  if (!info.isFile() || !validSize(info.size)) return null;
  return checkedImage(createReadStream(file), info.size);
}
