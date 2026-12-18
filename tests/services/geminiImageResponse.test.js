import { expect, it, vi } from 'vitest';
const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('undici', () => ({ Pool: class { request = request; } }));
vi.mock('../../src/config.js', () => ({ config: { requestTimeoutMs: 30000 } }));
import { generateImage } from '../../src/services/gemini.js';

it('returns a successful image response intact', async () => {
  const data = { candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'AA==' } }] } }] };
  request.mockResolvedValueOnce({ statusCode: 200, body: { json: async () => data } });
  await expect(generateImage('key', 'model', 'fixture')).resolves.toMatchObject({ status: 200, data });
  expect(request).toHaveBeenLastCalledWith(expect.objectContaining({
    path: '/v1beta/models/model:generateContent',
    body: expect.stringContaining('"responseModalities":["IMAGE","TEXT"]'),
  }));
});

it('drains invalid provider JSON without turning it into a ReferenceError', async () => {
  const dump = vi.fn().mockResolvedValue(undefined);
  request.mockResolvedValueOnce({ statusCode: 502, body: {
    json: async () => { throw new SyntaxError('fixture'); }, dump,
  } });
  await expect(generateImage('key', 'model', 'fixture')).resolves.toMatchObject({ status: 502, parseError: true });
  expect(dump).toHaveBeenCalledOnce();
});
