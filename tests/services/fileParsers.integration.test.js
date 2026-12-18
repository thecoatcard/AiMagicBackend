import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';

import { parseFileToContent } from '../../src/services/fileParsers.js';

describe('parseFileToContent() with SheetJS', () => {
  it('parses a real workbook buffer with the installed SheetJS release', async () => {
    const workbook = XLSX.utils.book_new();
    const worksheet = XLSX.utils.aoa_to_sheet([
      ['Name', 'Score'],
      ['Ada', 42],
    ]);
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Results');

    const data = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }).toString('base64');
    const result = await parseFileToContent({
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      data,
      name: 'results.xlsx',
    });

    expect(result).toEqual({
      type: 'text',
      text: '[File: results.xlsx]\n--- Sheet: Results ---\nName,Score\nAda,42',
    });
  });
});
