import { parentPort, workerData } from 'node:worker_threads';
import * as XLSX from 'xlsx';
import yauzl from 'yauzl';
import { spreadsheetLimits as caps } from './spreadsheetLimits.js';

class Limit extends Error {}

async function checkZip(buffer) {
  const zip = await new Promise((resolve, reject) =>
    yauzl.fromBuffer(buffer, { lazyEntries: true, validateEntrySizes: true, autoClose: false }, (error, file) =>
      error ? reject(error) : resolve(file)));
  try {
    if (zip.entryCount > caps.entries) throw new Limit();
    await new Promise((resolve, reject) => {
      let expanded = 0;
      zip.once('error', reject);
      zip.once('end', resolve);
      zip.on('entry', entry => {
        if (entry.uncompressedSize > caps.entryBytes || expanded + entry.uncompressedSize > caps.expandedBytes) {
          reject(new Limit());
          return;
        }
        if (entry.fileName.endsWith('/') && entry.uncompressedSize === 0) {
          zip.readEntry();
          return;
        }
        zip.openReadStream(entry, (error, stream) => {
          if (error) { reject(error); return; }
          let written = 0;
          stream.on('data', bytes => {
            written += bytes.length;
            if (written > caps.entryBytes || expanded + written > caps.expandedBytes) stream.destroy(new Limit());
          });
          stream.once('error', reject);
          stream.once('end', () => {
            expanded += written;
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  } finally {
    zip.close();
  }
}

async function readSheetData({ data, name, mimeType, textBudget }) {
  const buffer = Buffer.from(data, 'base64');
  if (buffer.length === 0) return { error: 'empty' };
  if (buffer.length > caps.inputBytes) throw new Limit();
  // Every ZIP-backed workbook must fit the expanded archive budget before SheetJS runs.
  const zipped = buffer[0] === 0x50 && buffer[1] === 0x4b;
  if (zipped) await checkZip(buffer);
  let utf8Csv;
  if (!zipped && mimeType === 'text/csv') {
    try { utf8Csv = new TextDecoder('utf-8', { fatal: true }).decode(buffer); }
    catch { /* Leave legacy encodings and UTF-16 BOM handling to SheetJS. */ }
  }
  const workbook = utf8Csv === undefined ? XLSX.read(buffer, { type: 'buffer' })
    : XLSX.read(utf8Csv, { type: 'string' });
  if (workbook.SheetNames.length > caps.sheets) throw new Limit();
  const label = name ? `[File: ${name}]` : '[Attached spreadsheet]';
  let accumulated = Buffer.byteLength(label, 'utf8');
  let totalCells = 0;
  const sections = [];
  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet?.['!ref']) continue;
    const range = XLSX.utils.decode_range(sheet['!ref']);
    const rows = range.e.r - range.s.r + 1;
    const columns = range.e.c - range.s.c + 1;
    if (!Number.isSafeInteger(rows) || !Number.isSafeInteger(columns) ||
        rows < 1 || columns < 1 || rows > caps.rows || columns > caps.columns) throw new Limit();
    totalCells += rows * columns;
    if (totalCells > caps.cells) throw new Limit();
    const csv = XLSX.utils.sheet_to_csv(sheet, { blankrows: false });
    if (!csv.trim()) continue;
    const section = `--- Sheet: ${sheetName} ---\n${csv}`;
    accumulated += (sections.length ? 2 : 1) + Buffer.byteLength(section, 'utf8');
    if (accumulated > textBudget) throw new Limit();
    sections.push(section);
  }
  return sections.length ? { text: `${label}\n${sections.join('\n\n')}` } : { error: 'empty' };
}

try {
  parentPort.postMessage(await readSheetData(workerData));
} catch (error) {
  parentPort.postMessage({ error: error instanceof Limit ? 'limit' : 'invalid' });
}
