import { 
  announcementPageQuery,
  parseAnnouncementCursor,
  createAnnouncement, 
  listAllAnnouncements, 
  deleteAnnouncement 
} from '../../db/announcements.js';
import { ObjectId } from 'mongodb';
import { getDb } from '../../db/client.js';
import { getAnnouncementDeliveryCounts } from '../../db/announcementCampaigns.js';

export async function adminAnnouncementsRoutes(fastify) {
  // ── POST /v1/admin/announcements — Create and send announcement (Owner only) ──
  fastify.post('/v1/admin/announcements', {
    schema: {
      body: {
        type: 'object',
        required: ['title', 'content', 'target_audience'],
        properties: {
          title: { type: 'string', minLength: 1 },
          content: { type: 'string', minLength: 1 },
          target_audience: { type: 'string', enum: ['all', 'premium'] },
        },
      },
    },
  }, async (request, reply) => {
    const { title, content, target_audience } = request.body;
    const created_by = request.user.email;

    const announcement = await createAnnouncement({ title, content, target_audience, created_by });
    return announcement;
  });

  fastify.get('/v1/admin/announcements/:id/delivery', { schema: {
    params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: '^[a-fA-F0-9]{24}$' } } },
  } }, async (request, reply) => {
    const _id = new ObjectId(request.params.id);
    const row = await (await getDb()).collection('announcements').findOne({ _id }, {
      projection: { 'campaign.state': 1 }, timeoutMS: 5000,
    });
    if (!row) return reply.code(404).send({ error: 'Announcement not found' });
    if (!row.campaign) return { delivery_status: 'legacy_untracked' };
    return { delivery_status: row.campaign.state, ...await getAnnouncementDeliveryCounts(_id) };
  });

  // ── GET /v1/admin/announcements — List all announcements (Owner only) ──
  fastify.get('/v1/admin/announcements', { schema: { querystring: announcementPageQuery } }, async (request, reply) => {
    const { cursor, limit } = request.query;
    const after = parseAnnouncementCursor(cursor);
    if (cursor !== undefined && !after) return reply.code(400).send({ error: 'Invalid announcement cursor' });
    const { items, nextCursor } = await listAllAnnouncements({ limit, after });
    if (nextCursor) reply.header('X-Next-Cursor', nextCursor);
    return items;
  });

  // ── DELETE /v1/admin/announcements/:id — Delete an announcement (Owner only) ──
  fastify.delete('/v1/admin/announcements/:id', {
    schema: {
      params: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string', pattern: '^[a-fA-F0-9]{24}$' } },
      },
    },
  }, async (request, reply) => {
    const { id } = request.params;
    let deleted;
    try { deleted = await deleteAnnouncement(id); }
    catch (error) {
      if (error.code === 'CAMPAIGN_IN_PROGRESS') return reply.code(409).send({ code: error.code, error: error.message });
      throw error;
    }
    if (!deleted) {
      reply.status(404);
      return { error: 'Announcement not found' };
    }
    return { success: true };
  });
}
