export const spreadsheetLimits = Object.freeze({
  inputBytes: 4 * 1024 * 1024,
  expandedBytes: 24 * 1024 * 1024,
  entryBytes: 12 * 1024 * 1024,
  entries: 512,
  sheets: 24,
  rows: 10_000,
  columns: 256,
  cells: 200_000,
  requestTextBytes: 512 * 1024,
  workers: 2,
  workerMs: 4000,
});
