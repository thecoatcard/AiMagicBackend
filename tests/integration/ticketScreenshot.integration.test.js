import { Readable } from 'node:stream';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { buildTestServer, makeToken } from './helpers/setup.js';

const root = '507f1f77bcf86cd799439011';
const message = '507f1f77bcf86cd799439012';
const url = '/v1/tickets/ticket-001/screenshot';
let app, getTicketById, getToolsBucket;
beforeAll(async () => {
  app = await buildTestServer();
  ({ getTicketById } = await import('../../src/db/tickets.js'));
  ({ getToolsBucket } = await import('../../src/db/gridfs.js'));
  return () => app.close();
});

function get(query = '', who = 'user@test.com') {
  getTicketById.mockResolvedValueOnce({
    id: 'ticket-001', user_email: who, screenshot_id: root,
  });
  if (who === 'user@test.com' && /^\?msg_idx=\d+$/.test(query)) {
    const offset = Number(query.slice(9));
    getTicketById.mockResolvedValueOnce({
      id: 'ticket-001', user_email: who, message_offset: offset,
      messages: offset === 0 ? [{ screenshot_id: message }] : [],
    });
  }
  return app.inject({ url: url + query, headers: { authorization: 'Bearer ' + makeToken() } });
}

describe('ticket screenshot selection', () => {
  it('returns the requested root and message using the stored image types', async () => {
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    const jpeg = Buffer.from('ffd8ffe0', 'hex');
    const find = vi.fn().mockReturnValueOnce({ next: async () => ({ filename: 'base.png', contentType: 'image/png' }) })
      .mockReturnValueOnce({ next: async () => ({ filename: 'reply.jpg', contentType: 'image/jpeg' }) });
    const download = vi.fn().mockReturnValueOnce(Readable.from([png])).mockReturnValueOnce(Readable.from([jpeg]));
    getToolsBucket.mockResolvedValueOnce({ find, openDownloadStream: download })
      .mockResolvedValueOnce({ find, openDownloadStream: download });
    for (const [query, id, type, bytes] of [['', root, 'image/png', png], ['?msg_idx=0', message, 'image/jpeg', jpeg]]) {
      const response = await get(query);
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toBe(type);
      expect(response.headers['cache-control']).toBe('private, no-store');
      expect(response.rawPayload).toEqual(bytes);
      expect(download.mock.lastCall[0].toHexString()).toBe(id);
    }
  });

  it.each([['?msg_idx=7', 404], ['?msg_idx=1', 404], ['?msg_idx=0note', 400], ['?msg_idx=0&msg_idx=1', 400]])(
    'never falls back to the ticket attachment for %s', async (query, status) => {
      getToolsBucket.mockClear();
      expect((await get(query)).statusCode).toBe(status);
      expect(getToolsBucket).not.toHaveBeenCalled();
    },
  );

  it('does not look up media for another user and distinguishes a storage failure from absence', async () => {
    getToolsBucket.mockClear();
    expect((await get('?msg_idx=0', 'another@example.test')).statusCode).toBe(403);
    expect(getToolsBucket).not.toHaveBeenCalled();
    getToolsBucket.mockResolvedValueOnce({ find: () => ({ next: async () => null }) })
      .mockRejectedValueOnce(new Error('fixture storage outage'));
    expect((await get()).statusCode).toBe(404);
    expect((await get()).statusCode).toBe(503);
  });

  it('recognizes legacy file extensions and rejects unsupported media', async () => {
    const download = vi.fn().mockReturnValue(Readable.from([Buffer.from('GIF89a')]));
    const find = vi.fn().mockReturnValueOnce({ next: async () => ({ filename: 'old.GIF' }) })
      .mockReturnValueOnce({ next: async () => ({ filename: 'unknown.data' }) });
    getToolsBucket.mockResolvedValueOnce({ find, openDownloadStream: download })
      .mockResolvedValueOnce({ find, openDownloadStream: download });
    expect((await get()).headers['content-type']).toBe('image/gif');
    expect((await get()).statusCode).toBe(415);
    expect(download).toHaveBeenCalledOnce();
  });
});