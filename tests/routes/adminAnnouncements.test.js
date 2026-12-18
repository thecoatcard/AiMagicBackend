import Fastify from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const storage = vi.hoisted(() => ({ deleteAnnouncement: vi.fn() }));
vi.mock('../../src/db/announcements.js', async importOriginal => ({
  ...await importOriginal(), ...storage, createAnnouncement: vi.fn(), listAllAnnouncements: vi.fn(),
}));
vi.mock('../../src/services/email.js', () => ({ sendEmail: vi.fn() }));
import { adminAnnouncementsRoutes } from '../../src/routes/admin/announcements.js';

let app;
beforeEach(async () => {
  storage.deleteAnnouncement.mockReset();
  app = Fastify();
  await app.register(adminAnnouncementsRoutes);
});
afterEach(async () => { await app.close(); });

it.each(['invalid-id', '507f1f77bcf86cd79943901', 'zzzzzzzzzzzzzzzzzzzzzzzz'])(
  'rejects malformed announcement ID %s before storage', async id => {
    const result = await app.inject({ method: 'DELETE', url: '/v1/admin/announcements/' + id });
    expect(result.statusCode).toBe(400);
    expect(storage.deleteAnnouncement).not.toHaveBeenCalled();
  },
);

it('keeps a valid absent ID separate from an acknowledged deletion', async () => {
  const id = '507f1f77bcf86cd799439011';
  storage.deleteAnnouncement.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const url = '/v1/admin/announcements/' + id;
  expect((await app.inject({ method: 'DELETE', url })).statusCode).toBe(404);
  const deleted = await app.inject({ method: 'DELETE', url });
  expect(deleted.statusCode).toBe(200);
  expect(deleted.json()).toEqual({ success: true });
  expect(storage.deleteAnnouncement).toHaveBeenCalledTimes(2);
});
