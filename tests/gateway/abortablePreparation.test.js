import { expect, it } from 'vitest';
import { abortablePreparation } from '../../src/gateway/abortablePreparation.js';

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