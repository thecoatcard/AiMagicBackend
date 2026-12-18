import { Worker } from 'node:worker_threads';
import { spreadsheetLimits } from './spreadsheetLimits.js';

let activeWorkers = 0;
const ERRORS = {
  limit: { status: 413, code: 'SPREADSHEET_LIMIT', message: 'Spreadsheet is too large to read safely. Split it into smaller files and try again.' },
  empty: { status: 400, code: 'BAD_REQUEST', message: 'Spreadsheet contains no readable data.' },
  invalid: { status: 400, code: 'BAD_REQUEST', message: 'Spreadsheet could not be read. Export it as a new XLSX or CSV and try again.' },
  busy: { status: 503, code: 'SPREADSHEET_BUSY', message: 'Spreadsheet processing is busy. Try again shortly.' },
  timeout: { status: 503, code: 'SPREADSHEET_TIMEOUT', message: 'Spreadsheet processing took too long. Try a smaller file.' },
};

function problem(kind) {
  const definition = ERRORS[kind];
  return Object.assign(new Error(definition.message), { statusCode: definition.status, code: definition.code });
}

function normalizeSpreadsheet(data, name, mimeType, textBudget) {
  if (data.length > Math.ceil(spreadsheetLimits.inputBytes / 3) * 4 || textBudget < 1 || (name?.length ?? 0) > 512) {
    return Promise.reject(problem('limit'));
  }
  if (activeWorkers >= spreadsheetLimits.workers) return Promise.reject(problem('busy'));
  let worker;
  try {
    worker = new Worker(new URL('./spreadsheetWorker.js', import.meta.url), {
      workerData: { data, name, mimeType, textBudget },
      execArgv: [],
      env: {},
      resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
    });
  } catch {
    return Promise.reject(problem('busy'));
  }
  activeWorkers++;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    function finish(value, error, exited = false) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!exited) void worker.terminate().catch(() => {});
      if (error) reject(problem(error));
      else resolve({ type: 'text', text: value });
    }
    timer = setTimeout(() => finish(null, 'timeout'), spreadsheetLimits.workerMs);
    let result;
    worker.once('message', value => { result = value; });
    worker.once('error', error => finish(null, error?.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'limit' : 'invalid'));
    worker.once('exit', code => {
      activeWorkers--;
      if (code === 0 && typeof result?.text === 'string' && Buffer.byteLength(result.text, 'utf8') <= textBudget) {
        finish(result.text, null, true);
      } else {
        finish(null, ['limit', 'empty'].includes(result?.error) ? result.error : 'invalid', true);
      }
    });
  });
}

/** Preserve native inline media; normalize spreadsheets away from the request event loop. */
export async function parseFileToContent({ mimeType, data, name }, textBudget = spreadsheetLimits.requestTextBytes) {
  if (mimeType === 'application/pdf' || mimeType.startsWith('video/') || mimeType.startsWith('audio/')) {
    return { type: 'inlineData', mimeType, data };
  }
  return normalizeSpreadsheet(data, name, mimeType, textBudget);
}

/** Keep one aggregate spreadsheet text limit across all attachments in a request. */
export async function parseFilesToContent(files) {
  const result = [];
  let remaining = spreadsheetLimits.requestTextBytes;
  for (const file of files) {
    const part = await parseFileToContent(file, remaining);
    if (part.type === 'text') remaining -= Buffer.byteLength(part.text, 'utf8');
    result.push(part);
  }
  return result;
}
