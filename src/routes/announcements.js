import { announcementPageQuery, listAnnouncementsForUser, parseAnnouncementCursor } from '../db/announcements.js';
import { getUser } from '../db/users.js';

export async function announcementsRoutes(fastify) {
  // ── GET /v1/announcements — List announcements for current user ──
  fastify.get('/v1/announcements', { schema: { querystring: announcementPageQuery } }, async (request, reply) => {
    const { cursor, limit } = request.query;
    const after = parseAnnouncementCursor(cursor);
    if (cursor !== undefined && !after) return reply.code(400).send({ error: 'Invalid announcement cursor' });
    const user = await getUser(request.user.email);
    const { items, nextCursor } = await listAnnouncementsForUser(user?.plan || 'free', { limit, after });
    if (nextCursor) reply.header('X-Next-Cursor', nextCursor);
    return items;
  });
}
