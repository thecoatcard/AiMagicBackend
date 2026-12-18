import { expect, it } from 'vitest';
import { compareLargeDocumentCohort, documentSizeClass, isObservedProviderTimeout, LARGE_PDF_BYTES } from '../../src/gateway/largeDocumentShadow.js';
import { createRoutingShadowStats } from '../../src/gateway/routingShadowStats.js';

const pdf = bytes => ({ mimeType: 'application/pdf', data: Buffer.alloc(bytes).toString('base64') });
it('classifies exact byte threshold and excludes mixed or small files', () => {
  expect(documentSizeClass({})).toBe('plain');
  expect(documentSizeClass({ files: [pdf(LARGE_PDF_BYTES - 1)] })).toBeNull();
  expect(documentSizeClass({ files: [pdf(LARGE_PDF_BYTES)] })).toBe('large_pdf');
  expect(documentSizeClass({ files: [pdf(LARGE_PDF_BYTES / 2), pdf(LARGE_PDF_BYTES / 2)] })).toBe('large_pdf');
  expect(documentSizeClass({ files: [pdf(LARGE_PDF_BYTES), { mimeType: 'text/plain', data: 'YQ==' }] })).toBeNull();
  expect(documentSizeClass({ files: [pdf(LARGE_PDF_BYTES), { mimeType: 'application/pdf', data: 'not base64' }] })).toBeNull();
  expect(documentSizeClass({ files: [pdf(LARGE_PDF_BYTES)], images: [{}] })).toBeNull();
});

it.each(['TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'])('accepts a confirmed transport timeout: %s', code => {
  expect(isObservedProviderTimeout({ code })).toBe(true);
  expect(isObservedProviderTimeout({ code }, AbortSignal.abort(new DOMException('cancelled', 'AbortError')))).toBe(false);
});

it('does not mistake cancellation or ambiguous failures for provider timeouts', () => {
  expect(isObservedProviderTimeout({ code: 'ECONNRESET' })).toBe(false);
  expect(isObservedProviderTimeout(new Error('this message mentions timeout'))).toBe(false);
  expect(isObservedProviderTimeout(new Error('wrapped'), AbortSignal.abort(new DOMException('deadline', 'TimeoutError')))).toBe(true);
  expect(isObservedProviderTimeout(null, AbortSignal.abort())).toBe(false);
});

const row = (model, documentCompleted, documentTimedOut) => ({ model, documentCompleted, documentTimedOut });
it('requires measured large and plain cohorts plus an eligible alternative', () => {
  const large = row('m1', 25, 5), plain = row('m1', 30, 0), alt = row('m2', 29, 1);
  expect(compareLargeDocumentCohort(large, plain, []).status).toBe('insufficient_evidence');
  expect(compareLargeDocumentCohort(large, row('m1', 29, 0), [alt]).status).toBe('insufficient_evidence');
  expect(compareLargeDocumentCohort(row('m1', 25, 4), plain, [alt]).status).toBe('insufficient_evidence');
  expect(compareLargeDocumentCohort(large, plain, [row('m2', 28, 1)]).status).toBe('insufficient_evidence');
  expect(compareLargeDocumentCohort(large, row('m1', 25, 5), [alt]).baseline).toBe('observe');
  expect(compareLargeDocumentCohort(large, plain, [row('m2', 24, 6)]).baseline).toBe('observe');
  expect(compareLargeDocumentCohort(large, plain, [alt])).toMatchObject({
    id: 7, baseline: 'trial_large_document_candidate',
    largePdf: { model: 'm1', measured: 30, timedOut: 5 }, plain: { model: 'm1', timedOut: 0 },
    alternative: { model: 'm2', measured: 30, timedOut: 1 },
  });
});

it('counts a confirmed document timeout without inventing a successful or confirmed request outcome', () => {
  const stats = createRoutingShadowStats();
  const route = { product: 'web', operation: 'web_generate', kind: 'generate' };
  stats.observe(route, { model: 'm1', shape: 16, attemptKind: 'primary', documentOutcome: 'timed_out' });
  expect(stats.snapshot(route, ['m1'], 'primary', 16)[0]).toMatchObject({ samples: 0, ok: 0, documentTimedOut: 1 });
  expect(stats.snapshot(route, ['m1'], 'primary', 0)[0]).toMatchObject({ documentTimedOut: 0 });
});
