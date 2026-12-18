import { describe, expect, it } from 'vitest';
import { createLegacySseUsageObserver, projectHiddenTerminalMetadata } from '../../src/routes/legacySseUsage.js';

const frame = value => 'data: ' + JSON.stringify(value) + '\r\n\r\n';
const done = 'data: [DONE]\n\n';
const output = (text = 'hello') => ({ candidates: [{ content: { parts: [{ text }] } }] });
const terminal = finishReason => ({ candidates: [{ finishReason }] });
const usage = usageMetadata => ({ usageMetadata });

function observe(...chunks) {
  const observer = createLegacySseUsageObserver();
  for (const chunk of chunks) observer.push(chunk);
  observer.finish();
  return observer;
}

describe('legacy SSE sideband observation', () => {
  it('drops hidden-only frames without public metadata and maps unrecognized terminal reasons to failure', () => {
    expect(projectHiddenTerminalMetadata(output('fixture'))).toBeNull();
    expect(projectHiddenTerminalMetadata({
      candidates: [{ finishReason: 'fixture internal reason' }], usageMetadata: { totalTokenCount: -1 },
    })).toEqual({ candidates: [{ finishReason: 'OTHER' }] });
  });

  it.each(['STOP', '[DONE]'])('does not count whitespace as output (%s)', end => {
    const final = end === 'STOP' ? frame(terminal(end)) : done;
    expect(observe(frame(output(' \t\n\u00a0')), final).succeeded).toBe(false);
    expect(observe(frame(output(' \t')), frame(output(' x ')), final).succeeded).toBe(true);
  });
  it('decodes arbitrarily split UTF-8, CRLF, and multiline data without retaining response text', () => {
    const encoded = Buffer.from('data: {"candidates":\r\ndata: [{"content":{"parts":[{"text":"café"}]}}]}\r\n\r\n' +
      frame(terminal('STOP')) + frame(usage({ candidatesTokenCount: 4 })));
    const chunks = Array.from(encoded, (_, i) => encoded.subarray(i, i + 1));
    const observer = observe(...chunks);
    expect(observer.succeeded).toBe(true);
    expect(observer.latest).toEqual({ candidatesTokenCount: 4 });
    expect(JSON.stringify(observer.latest)).not.toContain('café');
  });

  it('replaces only observed fields, keeps explicit zero, and never sums or invents counts', () => {
    const result = observe(
      frame(usage({ promptTokenCount: 20, candidatesTokenCount: 6, cachedContentTokenCount: 2 })),
      frame(output()),
      frame(terminal('MAX_TOKENS')),
      frame(usage({ candidatesTokenCount: 4, responseTokenCount: 3, toolUsePromptTokenCount: 0, unsafe: 'fixture' })),
      frame(usage({ promptTokenCount: null, candidatesTokenCount: 2.5, totalTokenCount: -1,
        cachedContentTokenCount: 2_147_483_648, thoughtsTokenCount: '5' })),
    );
    expect(result.succeeded).toBe(true);
    expect(result.latest).toEqual({ promptTokenCount: 20, candidatesTokenCount: 4,
      responseTokenCount: 3, cachedContentTokenCount: 2, toolUsePromptTokenCount: 0 });
    const observed = result.latest;
    observed.promptTokenCount = 99;
    expect(result.latest.promptTokenCount).toBe(20);
  });

  it('accepts framed DONE after meaningful output and fences subsequent frames', () => {
    const result = observe(frame(output()) + frame(usage({ totalTokenCount: 2 })) + done +
      frame(usage({ totalTokenCount: 99 })) + frame(terminal('SAFETY')));
    expect(result.succeeded).toBe(true);
    expect(result.latest).toEqual({ totalTokenCount: 2 });
  });

  it.each([
    [': keepalive\n\n', done],
    [frame(terminal('STOP'))],
    [frame(usage({ totalTokenCount: 2 })), done],
    [frame(output('')), done],
    [frame(output()), 'data: [DONE]\n'],
    [frame(output()), frame(terminal('STOP')).trimEnd().slice(0, -1)],
    [frame(output())],
    [frame(output()), frame(terminal('STOP')), 'data: {"partial"'],
    [frame(output()), frame(terminal('STOP')), frame({ error: { message: 'fixture' } })],
    [frame(output()), frame(terminal('STOP')), frame({ promptFeedback: { blockReason: 'SAFETY' } })],
    [frame(output()), frame(terminal('SAFETY')), done],
    [frame(output()), 'data: {malformed}\n\n', done],
    [frame({ candidates: [{ content: { parts: [{ thought: true, text: 'fixture' }] } }] }), done],
  ])('rejects incomplete, blocked, or non-output completion (%#)', (...chunks) => {
    expect(observe(...chunks).succeeded).toBe(false);
  });

  it('accepts complete JSON at clean EOF but does not trust an unframed terminal event after interruption', () => {
    const complete = frame(terminal('STOP')).slice(0, -2);
    expect(observe(frame(output()), complete).succeeded).toBe(true);
    const interrupted = createLegacySseUsageObserver();
    interrupted.push(frame(output()) + complete);
    interrupted.finish({ clean: false });
    expect(interrupted.succeeded).toBe(false);
  });

  it('preserves observed counters even when output is rejected', () => {
    const observer = observe(frame(usage({ totalTokenCount: 0 })), frame(terminal('SAFETY')));
    expect(observer.succeeded).toBe(false);
    expect(observer.latest).toEqual({ totalTokenCount: 0 });
    expect(observe(frame(output()), done).latest).toBeNull();
  });

  it('discards oversized events, resumes later valid usage, and does not accept a misleading DONE', () => {
    const observer = observe(Buffer.from('data: ' + 'x'.repeat(1024 * 1024 + 64) + '\n\n' +
      frame(usage({ totalTokenCount: 4 })) + frame(output()) + done));
    expect(observer.latest).toEqual({ totalTokenCount: 4 });
    expect(observer.succeeded).toBe(false);
  });

  it('counts a visible tool part or binary output as evidence, not just text', () => {
    const tool = { functionCall: { name: 'lookup', args: {} } };
    const audio = { inlineData: { mimeType: 'audio/pcm', data: 'AQI=' } };
    for (const part of [tool, audio]) {
      expect(observe(frame({ candidates: [{ content: { parts: [part] }, finishReason: 'STOP' }] })).succeeded).toBe(true);
    }
  });
});
