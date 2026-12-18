import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { parseFileToContent, parseFilesToContent } from '../../src/services/fileParsers.js';

const csv = (text, name) => ({ mimeType: 'text/csv', data: Buffer.from(text).toString('base64'), name });
const mimeType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const workbookFile = (rows, name) => {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), 'Results');
  return { mimeType, data: XLSX.write(book, { type: 'buffer', bookType: 'xlsx', compression: true }).toString('base64'), name };
};

describe('bounded file parsing', () => {
  it.each(['application/pdf', 'video/mp4', 'audio/wav'])('keeps %s native and unchanged', async mimeType => {
    const data = 'base64-media';
    await expect(parseFileToContent({ mimeType, data })).resolves.toEqual({ type: 'inlineData', mimeType, data });
  });

  it('preserves filename labels and CSV content', async () => {
    await expect(parseFileToContent(csv('name,score\nAda,42', 'results.csv'))).resolves.toMatchObject({
      type: 'text', text: expect.stringMatching(/^\[File: results\.csv\].*name,score\nAda,42/s),
    });
    await expect(parseFileToContent(csv('name,score\nAda,42'))).resolves.toMatchObject({
      text: expect.stringContaining('[Attached spreadsheet]'),
    });
  });

  it('rejects empty spreadsheets rather than sending a misleading empty attachment', async () => {
    await expect(parseFileToContent(csv(''))).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('no readable data') });
  });

  it('rejects a regular but overly wide table before rendering it as text', async () => {
    const file = workbookFile([Array.from({ length: 257 }, (_, idx) => 'Column ' + idx)], 'wide.xlsx');
    await expect(parseFileToContent(file)).rejects.toMatchObject({ statusCode: 413, code: 'SPREADSHEET_LIMIT' });
  });

  it('rejects compressed workbooks that exceed the expanded entry budget', async () => {
    const data = Array.from({ length: 450 }, (_, idx) => [idx, 'a'.repeat(30000)]);
    const file = workbookFile(data, 'large.xlsx');
    expect(Buffer.from(file.data, 'base64').length).toBeLessThan(4 * 1024 * 1024);
    await expect(parseFileToContent(file)).rejects.toMatchObject({ statusCode: 413, code: 'SPREADSHEET_LIMIT' });
  }, 10000);

  it('counts extracted UTF-8 bytes across multiple ordinary attachments', async () => {
    const lines = Array.from({ length: 200 }, (_, idx) => idx + ',' + 'é'.repeat(750)).join('\n');
    const first = csv(lines, 'first.csv');
    const second = csv(lines, 'second.csv');
    await expect(parseFileToContent(first)).resolves.toMatchObject({ type: 'text', text: expect.stringContaining('éé') });
    await expect(parseFilesToContent([first, second])).rejects.toMatchObject({ statusCode: 413, code: 'SPREADSHEET_LIMIT' });
  }, 10000);
});
