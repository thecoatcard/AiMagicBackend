import { decodedBase64Bytes } from './requestContract.js';
import { SHADOW_MIN_SAMPLE } from './routingShadowStats.js';
import { evaluateOpsShadow } from './opsShadowPlaybook.js';

export const LARGE_PDF_BYTES = 2 * 1024 * 1024;

export function documentSizeClass({ files, images }) {
  if (images?.length) return null;
  if (!files?.length) return 'plain';
  if (!files.every(file => file?.mimeType === 'application/pdf' && typeof file.data === 'string')) return null;
  let bytes = 0;
  for (const file of files) {
    const size = decodedBase64Bytes(file.data);
    if (size < 1) return null;
    bytes += size;
  }
  return bytes >= LARGE_PDF_BYTES ? 'large_pdf' : null;
}

export function isObservedProviderTimeout(error, signal) {
  if (signal?.aborted) return signal.reason?.name === 'TimeoutError';
  return ['TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(error?.code);
}

export function compareLargeDocumentCohort(actualLarge, actualPlain, eligibleLarge, now = Date.now) {
  const measured = row => row?.documentCompleted + row?.documentTimedOut;
  const sufficient = row => measured(row) >= SHADOW_MIN_SAMPLE;
  const rate = row => row.documentTimedOut / measured(row);
  if (!sufficient(actualLarge) || !sufficient(actualPlain)) return { id: 7, status: 'insufficient_evidence' };
  const [best] = eligibleLarge.filter(row => row.model !== actualLarge.model && sufficient(row))
    .sort((a, b) => (rate(a) - rate(b)) || (measured(b) - measured(a)));
  if (!best) return { id: 7, status: 'insufficient_evidence' };
  const { status, baseline, options } = evaluateOpsShadow({
    id: 7, samples: Math.min(measured(actualLarge), measured(actualPlain), measured(best)), observedAt: now(),
    stats: { largeTimeoutRate: rate(actualLarge), plainTimeoutRate: rate(actualPlain), alternativeLargeTimeoutRate: rate(best) },
  }, { now });
  const exposure = row => ({ model: row.model, measured: measured(row), timedOut: row.documentTimedOut });
  return { id: 7, status, baseline, options, largePdf: exposure(actualLarge), plain: exposure(actualPlain), alternative: exposure(best) };
}
