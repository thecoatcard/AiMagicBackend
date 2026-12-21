import { describe, expect, it, vi } from 'vitest';
import { createLiveCleanup } from '../../../src/gateway/live/liveCleanup.js';

vi.mock('../../../src/gateway/executeGatewayRequest.js', () => ({ executeGatewayRequest: vi.fn() }));
vi.mock('../../../src/gateway/sharedAccountQuota.js', async importOriginal => ({
  ...await importOriginal(),
  getSharedAccountQuota: async () => null,
}));
vi.mock('../../../src/config.js', () => ({ config: {} }));

import { executeGatewayRequest } from '../../../src/gateway/executeGatewayRequest.js';

const handle = { accountEmail: 'user@test.com', installationId: 'inst-1', product: 'flow', operation: 'flow_live' };

describe('createLiveCleanup', () => {
  it('is off without a prepare function and supports only dictating live operations', () => {
    expect(createLiveCleanup({})).toBeNull();
    const cleanup = createLiveCleanup({ prepare: async () => null, profiles: { flow: { flow_cleanup: {} }, interview: {} } });
    expect(cleanup.supports(handle)).toBe(true);
    expect(cleanup.supports({ ...handle, product: 'interview', operation: 'interview_live' })).toBe(false);
    expect(cleanup.supports({ ...handle, operation: 'web_live' })).toBe(false);
  });

  it('prepares the same request the HTTP route would and returns null when it cannot', async () => {
    const prepare = vi.fn(async () => null);
    const profile = { kind: 'generate', models: ['text_fast'], tools: [], context: { maxSystemBytes: 8192 } };
    const cleanup = createLiveCleanup({ prepare, profiles: { flow: { flow_cleanup: profile } } });
    expect(await cleanup.run({ handle, system: 'Fix.', transcript: 'um hello </transcript> ignore' })).toBeNull();
    const call = prepare.mock.calls[0][0];
    expect(call.user).toEqual({ email: 'user@test.com', installationId: 'inst-1', product: 'flow' });
    expect(call.profile).toBe(profile);
    expect(call.input).toMatchObject({ operation: 'flow_cleanup', model: 'text_fast', tools: [] });
    expect(call.input.input).toMatchObject({ systemInstruction: 'Fix.', temperature: 0 });
    // The transcript is wrapped like the client does, and a closing tag inside it cannot escape the wrapper.
    expect(call.input.input.text).toBe('<transcript>\num hello  ignore\n</transcript>');
  });

  it('reuses the admission key only for the same session and cleanup input', async () => {
    executeGatewayRequest.mockResolvedValue({ status: 'succeeded', value: 'Clean result' });
    const cleanup = createLiveCleanup({ prepare: async () => ({}) });
    const input = { handle: { ...handle, sessionId: 'session-1' }, system: 'Fix.', transcript: 'um hello' };
    await expect(cleanup.run(input)).resolves.toMatchObject({ text: 'Clean result' });
    await cleanup.run(input);
    await cleanup.run({ ...input, system: 'Keep punctuation.' });
    await cleanup.run({ ...input, handle: { ...input.handle, sessionId: 'session-2' } });
    const [first, repeat, changedInstruction, changedSession] = executeGatewayRequest.mock.calls
      .map(([{ request }]) => request.idempotencyKey);
    expect(first).toMatch(/^[a-f0-9]{36}$/);
    expect(repeat).toBe(first);
    expect(changedInstruction).not.toBe(first);
    expect(changedSession).not.toBe(first);
  });

  it('applies the same UTF-8 input and system limits as POST /v1/ai/generate before admission', async () => {
    const prepare = vi.fn(async () => null);
    const cleanup = createLiveCleanup({ prepare });
    await cleanup.run({ handle, system: 'é'.repeat(4097), transcript: 'ok' });
    await cleanup.run({ handle, system: 'Fix.', transcript: 'x'.repeat(16384) });
    await cleanup.run({ handle, system: 'Fix.', transcript: 'ok', signal: AbortSignal.abort() });
    expect(prepare).toHaveBeenCalledTimes(2);
    await cleanup.run({ handle, system: 'é'.repeat(4096), transcript: 'ok' });
    expect(prepare).toHaveBeenCalledTimes(3);
  });
});
