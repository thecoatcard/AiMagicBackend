import { describe, expect, it, vi } from 'vitest';
import { flowStreamStartBudgetMs, setFlowStreamStartDeadline, abortablePreparation } from '../../src/gateway/flowStreamDeadline.js';

describe('Flow first-output deadline', () => {
  const input = { product: 'flow', operation: 'flow_chat', input: { text: 'Hi!' } };
  it('distinguishes a bare greeting from real work and leaves other products untouched', () => {
    expect(flowStreamStartBudgetMs(input)).toBe(16000);
    for (const extra of [{ text: 'Hi, check Gmail' }, { history: [{}] }, { images: [{}] }, {files:[{}]}]) {
      expect(flowStreamStartBudgetMs({ ...input, input: { ...input.input, ...extra } })).toBe(38000);
    }
    expect(flowStreamStartBudgetMs({ ...input, product: 'web' })).toBeNull();
  });
  it('expires a silent request but never interrupts a started stream', async () => {
    vi.useFakeTimers();
    try {
      const onTimeout = vi.fn();
      setFlowStreamStartDeadline({ budgetMs: 100, started: () => false, onTimeout });
      setFlowStreamStartDeadline({ budgetMs: 100, started: () => true, onTimeout });
      const clear = setFlowStreamStartDeadline({ budgetMs: 100, started: () => false, onTimeout });
      clear();
      await vi.advanceTimersByTimeAsync(100);
      expect(onTimeout).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
});
it('abandoning stalled preparation cannot wait for it or execute a later result', async () => {
  const c = new AbortController();
  let complete;
  const pending = abortablePreparation(() => new Promise(resolve => { complete = resolve; }), c.signal);
  await Promise.resolve();
  c.abort();
  await expect(pending).resolves.toBeNull();
  complete('late');
  await expect(abortablePreparation(() => { throw Error('must not start'); }, c.signal)).resolves.toBeNull();
});