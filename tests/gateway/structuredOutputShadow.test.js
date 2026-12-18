import { expect, it } from 'vitest';
import { compareStructuredCohort, createStructuredStreamObserver, inspectStructuredReply, STRUCTURED_SHADOW_BYTES } from '../../src/gateway/structuredOutputShadow.js';

it.each([
  ['{"a":1}', false, 'valid'], ['[]', false, 'valid'], ['null', false, 'valid'], ['7', false, 'valid'],
  ['{}', true, 'valid'], ['[]', true, 'invalid'], ['null', true, 'invalid'], ['"hello"', true, 'invalid'],
  ['{bad}', false, 'invalid'], ['   ', false, 'invalid'], ['{} {}', false, 'invalid'],
  ['', false, 'unverified'], [null, false, 'unverified'],
  ['x'.repeat(STRUCTURED_SHADOW_BYTES + 1), false, 'unverified'],
  ['é'.repeat(STRUCTURED_SHADOW_BYTES / 2 + 1), false, 'unverified'],
])('classifies bounded JSON fixture %# without exposing content', (text, objectOnly, verdict) => {
  expect(inspectStructuredReply(text, { objectOnly })).toBe(verdict);
});

it('joins streamed fragments, releases its buffer, and abstains for truncated or oversized streams', () => {
  const stream = createStructuredStreamObserver();
  stream.append('{"a":');
  stream.append('true}');
  expect(stream.finish('STOP')).toBe('valid');
  expect(stream.finish('STOP')).toBe('unverified');
  const truncated = createStructuredStreamObserver();
  truncated.append('{');
  expect(truncated.finish('MAX_TOKENS')).toBe('unverified');
  const overflow = createStructuredStreamObserver();
  overflow.append('é'.repeat(STRUCTURED_SHADOW_BYTES / 2));
  overflow.append('x');
  overflow.append('ignored');
  expect(overflow.finish('STOP')).toBe('unverified');
});

const row = (model, structuredValid, structuredInvalid, structuredUnverified = 0) => ({
  model, structuredValid, structuredInvalid, structuredUnverified,
});

it('requires at least 30 verified replies on each comparable model and disregards unchecked size/truncation', () => {
  expect(compareStructuredCohort([row('m1', 29, 0, 300), row('m2', 100, 0)], 'm1').status).toBe('insufficient_evidence');
  expect(compareStructuredCohort([row('m1', 25, 5), row('m2', 100, 0)], 'ghost').status).toBe('insufficient_evidence');
  expect(compareStructuredCohort([row('m1', 25, 5), row('m2', 29, 0)], 'm1').status).toBe('insufficient_evidence');
  expect(compareStructuredCohort([row('m1', 99, 1), row('m2', 100, 0)], 'm1').baseline).toBe('observe');
  const report = compareStructuredCohort([row('m1', 27, 3, 400), row('m2', 100, 0), row('m3', 50, 1)], 'm1');
  expect(report).toMatchObject({ id: 6, baseline: 'prefer_validated_json_candidate',
    actual: { model: 'm1', verified: 30, invalid: 3, unverified: 400 }, alternative: { model: 'm2', verified: 100, invalid: 0 } });
});
