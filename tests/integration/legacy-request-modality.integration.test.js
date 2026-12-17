import { Readable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { buildTestServer, makeToken } from './helpers/setup.js';
import { logRequest } from '../../src/db/logger.js';
import { streamGenerateContent } from '../../src/services/gemini.js';

it('records only an explicit single audio or text modality on the legacy stream route', async () => {
  const app = await buildTestServer();
  try {
    for (const [modalities, wanted] of [
      [['AUDIO'],'audio'], [['TEXT'],'text'], [['TEXT','AUDIO'],undefined], [undefined,undefined],
    ]) {
      vi.mocked(logRequest).mockClear();
      vi.mocked(streamGenerateContent).mockResolvedValueOnce({status:200,bodyStream:Readable.from([
        'data: {"candidates":[{"content":{"parts":[{"text":"Fixture"}]},"finishReason":"STOP"}]}\n\n',
      ])});
      const result = await app.inject({
        method:'POST',url:'/v1/generate/stream',headers:{authorization:'Bearer '+makeToken({client:'coatcard'})},
        payload:{prompt:'Fixture notes',model:'test-model', ...(modalities ? {responseModalities:modalities} : {})},
      });
      expect(result.statusCode).toBe(200);
      expect(logRequest).toHaveBeenCalledOnce();
      const row = vi.mocked(logRequest).mock.calls[0][0];
      if (wanted) expect(row.requested_modality).toBe(wanted);
      else expect(row).not.toHaveProperty('requested_modality');
    }
  } finally {
    vi.mocked(streamGenerateContent).mockReset();
    await app.close();
  }
});
