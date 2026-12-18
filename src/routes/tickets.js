import {
  createTicket,
  getTicketById,
  listTickets,
  updateTicket,
  updateTicketWithNotesVersion,
  deleteTicket,
  getTicketStats,
  bulkCloseTickets,
  appendMessage,
  createDirectChat,
} from '../db/tickets.js';
import { TICKET_STATUSES as VALID_STATUSES } from '../db/ticketStatuses.js';
import { requireAdmin, requireOwner } from '../auth/roles.js';
import {
  notifyTicketCreated,
  notifyTicketReply,
  notifyTicketClosed,
  notifyAdminNewTicket,
} from '../services/notifications.js';
import { writeAuditLog } from '../db/auditLog.js';
import path from 'path';
import { ObjectId } from 'mongodb';
import { getToolsBucket } from '../db/gridfs.js';
import { discardTicketUpload, stageTicketUpload } from '../db/ticketAttachments.js';

const ACCOUNT_EMAIL = /^[^\s@]+@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const VALID_PRIORITIES = ['low', 'medium', 'high'];
const SCREENSHOT_MEDIA_TYPES = new Map([
  ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.png', 'image/png'],
  ['.webp', 'image/webp'], ['.gif', 'image/gif'],
]);
const SCREENSHOT_TYPES = new Set(SCREENSHOT_MEDIA_TYPES.values());

function screenshotContentType(file) {
  const stored = [file.metadata?.contentType, file.contentType]
    .find(value => typeof value === 'string' && SCREENSHOT_TYPES.has(value.toLowerCase()));
  return stored?.toLowerCase() || SCREENSHOT_MEDIA_TYPES.get(path.extname(file.filename || '').toLowerCase());
}

function ticketForViewer(ticket, role) {
  if (role === 'admin' || role === 'owner') return ticket;
  const { admin_notes, admin_notes_version, ...visible } = ticket;
  return visible;
}

export async function ticketsRoutes(fastify) {
  // ── POST /v1/tickets — create a ticket (any authenticated user) ────────────
  fastify.post('/v1/tickets', async (request, reply) => {
    if (!request.isMultipart()) {
      reply.status(400);
      return { error: 'Request must be multipart/form-data', code: 'BAD_REQUEST' };
    }

    let subject, description, priority = 'medium', screenshotId = null;
    const ticketId = new ObjectId().toHexString();
    const parts = request.parts();

    let bucket;

    for await (const part of parts) {
      if (part.type === 'file') {
        if (part.fieldname === 'screenshot') {
          const ext = path.extname(part.filename).slice(1).toLowerCase();
          const allowed = ['jpg', 'jpeg', 'png', 'webp', 'gif'];
          if (!allowed.includes(ext)) {
            part.file.resume();
            reply.status(400);
            return { error: 'Invalid file type. Only JPG, PNG, and WebP are allowed.', code: 'INVALID_FILE' };
          }
          
          if (screenshotId) {
            part.file.resume();
            await discardTicketUpload(screenshotId, ticketId).catch(() => {});
            return reply.code(400).send({ error: 'Only one screenshot is allowed.', code: 'INVALID_FILE' });
          }
          bucket ??= await getToolsBucket();
          screenshotId = await stageTicketUpload(bucket, part, {
            contentType: part.mimetype || `image/${ext === 'jpg' ? 'jpeg' : ext}`,
            ticketId, type: 'ticket_screenshot', uploader: request.user.email,
          });
        } else {
          part.file.resume();
        }
      } else {
        if (part.fieldname === 'subject') subject = part.value;
        if (part.fieldname === 'description') description = part.value;
        if (part.fieldname === 'priority') priority = part.value;
      }
    }

    if (!subject || subject.length < 3) {
      await discardTicketUpload(screenshotId, ticketId).catch(() => {});
      reply.status(400);
      return { error: 'Subject is required (min 3 chars)', code: 'BAD_REQUEST' };
    }
    if (!description || description.length < 10) {
      await discardTicketUpload(screenshotId, ticketId).catch(() => {});
      reply.status(400);
      return { error: 'Description is required (min 10 chars)', code: 'BAD_REQUEST' };
    }
    if (!VALID_PRIORITIES.includes(priority)) {
      await discardTicketUpload(screenshotId, ticketId).catch(() => {});
      reply.status(400);
      return { error: `priority must be one of: ${VALID_PRIORITIES.join(', ')}`, code: 'INVALID_PRIORITY' };
    }

    let ticket;
    try {
      ticket = await createTicket({
        userEmail: request.user.email,
        subject,
        description,
        priority,
        screenshotId,
        ticketId,
      });
    } catch (err) {
      reply.status(503);
      return { error: 'Database unavailable', code: 'DB_UNAVAILABLE' };
    }

    notifyTicketCreated(request.user.email, {
      ticketId:    ticket.id,
      subject,
      priority:    ticket.priority,
      description,
    });
    notifyAdminNewTicket({
      ticketId:    ticket.id,
      userEmail:   request.user.email,
      subject,
      priority:    ticket.priority,
      description,
    });

    reply.status(201);
    return ticketForViewer(ticket, request.user.role);
  });
  
  // ── POST /v1/tickets/direct — admin initiates a chat (admin only) ─────────
  fastify.post('/v1/tickets/direct', {
    preHandler: requireAdmin,
    schema: {
      body: {
        type: 'object',
        required: ['userEmail', 'text'],
        properties: {
          userEmail: { type: 'string', format: 'email' },
          text:      { type: 'string', minLength: 1 },
        },
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    const { userEmail, text } = request.body;
    
    // Create new direct chat
    const ticket = await createDirectChat({ userEmail, text });
    
    // Notify user
    notifyTicketReply(userEmail, { 
      ticketId: ticket.id, 
      subject: ticket.subject, 
      adminResponse: text, 
      status: ticket.status 
    });

    writeAuditLog({ 
      actorEmail: request.user.email, 
      action: 'admin_initiate_chat', 
      targetEmail: userEmail,
      meta: { ticketId: ticket.id } 
    });

    reply.status(201);
    return ticketForViewer(ticket, request.user.role);
  });

  fastify.get('/v1/tickets/:id/screenshot', async (request, reply) => {
    const { msg_idx } = request.query;
    const ticket = await getTicketById(request.params.id, { summary: true });
    if (!ticket) {
      reply.status(404);
      return { error: 'Ticket not found', code: 'NOT_FOUND' };
    }

    // Auth check: Admin or owner of the ticket
    const isAdmin = request.user.role === 'admin' || request.user.role === 'owner';
    if (!isAdmin && ticket.user_email !== request.user.email) {
      reply.status(403);
      return { error: 'Forbidden', code: 'FORBIDDEN' };
    }

    let screenshotId = ticket.screenshot_id;
    if (msg_idx !== undefined) {
      const idx = typeof msg_idx === 'string' && /^[0-9]+$/.test(msg_idx) ? Number(msg_idx) : NaN;
      if (!Number.isSafeInteger(idx)) {
        return reply.code(400).send({ error: 'Invalid message index', code: 'INVALID_MESSAGE_INDEX' });
      }
      const page = idx <= 2_000_000_000 ? await getTicketById(request.params.id, { offset: idx, limit: 1 }) : null;
      screenshotId = page?.messages?.[0]?.screenshot_id;
    }

    if (screenshotId && ObjectId.isValid(screenshotId)) {
      const fileId = new ObjectId(screenshotId);
      let bucket, file;
      try {
        bucket = await getToolsBucket();
        file = await bucket.find({ _id: fileId }, { limit: 1, maxTimeMS: 5000 }).next();
      } catch {
        return reply.code(503).send({ error: 'Screenshot storage unavailable', code: 'DB_UNAVAILABLE' });
      }
      if (file) {
        const contentType = screenshotContentType(file);
        if (!contentType) {
          return reply.code(415).send({ error: 'Unsupported screenshot type', code: 'INVALID_FILE' });
        }
        return reply.type(contentType).header('X-Content-Type-Options', 'nosniff')
          .header('Cache-Control', 'private, no-store').send(bucket.openDownloadStream(fileId));
      }
    }

    reply.status(404);
    return { error: 'Screenshot not found', code: 'NOT_FOUND' };
  });

  // ── GET /v1/tickets/stats — ticket statistics (admin only) ───────────────
  fastify.get('/v1/tickets/stats', {
    preHandler: requireAdmin,
  }, async (request, reply) => {
    try {
      return await getTicketStats();
    } catch {
      reply.status(503);
      return { error: 'Database unavailable', code: 'DB_UNAVAILABLE' };
    }
  });

  // ── POST /v1/tickets/bulk-close — bulk close/resolve tickets (admin only) ──
  fastify.post('/v1/tickets/bulk-close', {
    preHandler: requireAdmin,
    schema: {
      body: {
        type: 'object',
        required: ['ids', 'status'],
        properties: {
          ids:    { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 100 },
          status: { type: 'string', enum: ['resolved', 'closed'] },
        },
        additionalProperties: false,
      },
    },
  }, async (request) => {
    const { ids, status } = request.body;
    const result = await bulkCloseTickets(ids, status);
    writeAuditLog({ actorEmail: request.user.email, action: `bulk_${status}_tickets`, meta: { ids, count: result.modified } });
    return result;
  });

  // ── GET /v1/tickets — list tickets ─────────────────────────────────────────
  //   Users see only their own tickets; admins see all (filterable by status).
  fastify.get('/v1/tickets', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          status:   { type: 'string', enum: VALID_STATUSES },
          priority: { type: 'string', enum: VALID_PRIORITIES },
          limit:    { type: 'integer', minimum: 1, maximum: 200, default: 50 },
          skip:     { type: 'integer', minimum: 0, default: 0 },
          // Admin-only filters
          email:    { type: 'string' },
          include_status_counts: { type: 'boolean', default: false },
          search:   { type: 'string', maxLength: 100 },
          from:     { type: 'string' },
          to:       { type: 'string' },
        },
      },
    },
  }, async (request, reply) => {
    const { status, priority, limit, skip, email, search, from, to, include_status_counts } = request.query;
    const isAdmin = request.user.role === 'admin' || request.user.role === 'owner';

    if (include_status_counts) {
      if (!isAdmin) return requireAdmin(request, reply);
      if (typeof email !== 'string' || email.length > 320 || !ACCOUNT_EMAIL.test(email)) {
        return reply.code(400).send({ error: 'A valid account email is required for the status counts', code: 'BAD_REQUEST' });
      }
    }

    let userEmail;
    if (isAdmin && email) {
      userEmail = email; // admin filtering by specific user
    } else if (!isAdmin) {
      userEmail = request.user.email; // user always sees only their own
    }
    // isAdmin with no email filter → see all

    // Non-admins cannot use search/date filters
    const adminSearch = isAdmin ? search : undefined;
    const adminFrom   = isAdmin ? from   : undefined;
    const adminTo     = isAdmin ? to     : undefined;

    let result;
    try {
      result = await listTickets({ userEmail, status, priority, limit, skip, search: adminSearch, from: adminFrom, to: adminTo, includeStatusCounts: include_status_counts });
    } catch {
      reply.status(503);
      return { error: 'Database unavailable', code: 'DB_UNAVAILABLE' };
    }
    return { ...result, tickets: result.tickets.map(ticket => ticketForViewer(ticket, request.user.role)) };
  });

  // ── GET /v1/tickets/:id — get a single ticket ──────────────────────────────
  //   Users can only view their own tickets.
  fastify.get('/v1/tickets/:id', {
    schema: { querystring: { type: 'object', properties: {
      messages_offset: { type: 'integer', minimum: 0, maximum: 2000000000 },
      messages_limit: { type: 'integer', minimum: 1, maximum: 100 },
    } } },
  }, async (request, reply) => {
    const { messages_offset, messages_limit } = request.query;
    const paging = messages_offset !== undefined || messages_limit !== undefined
      ? { offset: messages_offset ?? 0, limit: messages_limit ?? 50 } : undefined;
    const ticket = await getTicketById(request.params.id, paging ? { summary: true } : undefined);

    if (!ticket) {
      reply.status(404);
      return { error: 'Ticket not found', id: request.params.id };
    }

    // Ownership check for non-admins
    if (request.user.role !== 'admin' && request.user.role !== 'owner' && ticket.user_email !== request.user.email) {
      reply.status(403);
      return { error: 'Forbidden', code: 'FORBIDDEN' };
    }

    if (!paging) return ticketForViewer(ticket, request.user.role);
    const selected = await getTicketById(request.params.id, paging);
    if (!selected) return reply.code(404).send({ error: 'Ticket not found', id: request.params.id });
    if (selected.user_email !== ticket.user_email) {
      return reply.code(503).send({ code: 'TICKET_LOOKUP_UNAVAILABLE', error: 'Could not confirm the ticket message page.' });
    }
    return ticketForViewer(selected, request.user.role);
  });

  // ── POST /v1/tickets/:id/messages — add a message to chat ─────────────
  fastify.post('/v1/tickets/:id/messages', async (request, reply) => {
    const isAdmin = request.user.role === 'admin' || request.user.role === 'owner';
    const ticket = await getTicketById(request.params.id, { summary: true });

    if (!ticket) {
      reply.status(404);
      return { error: 'Ticket not found', code: 'NOT_FOUND' };
    }

    // Auth check
    if (!isAdmin && ticket.user_email !== request.user.email) {
      reply.status(403);
      return { error: 'Forbidden', code: 'FORBIDDEN' };
    }

    let text = '', screenshotId = null;
    let bucket;

    if (request.isMultipart()) {
      const parts = request.parts();
      bucket = await getToolsBucket();
      for await (const part of parts) {
        if (part.type === 'file') {
          if (part.fieldname === 'screenshot' || part.fieldname === 'image') {
            const ext = path.extname(part.filename).slice(1).toLowerCase();
            if (!['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(ext)) {
              part.file.resume();
              reply.status(400);
              return { error: 'Invalid image file type', code: 'INVALID_FILE' };
            }
            if (screenshotId) {
              part.file.resume();
              await discardTicketUpload(screenshotId, request.params.id).catch(() => {});
              return reply.code(400).send({ error: 'Only one screenshot is allowed.', code: 'INVALID_FILE' });
            }
            screenshotId = await stageTicketUpload(bucket, part, {
              contentType: part.mimetype || `image/${ext === 'jpg' ? 'jpeg' : ext}`,
              ticketId: request.params.id, type: 'chat_image', uploader: request.user.email,
            });
          } else {
            part.file.resume();
          }
        } else if (part.fieldname === 'text') {
          text = part.value;
        }
      }
    } else {
      text = request.body.text;
    }

    if (!text && !screenshotId) {
      reply.status(400);
      return { error: 'Message text or image is required', code: 'BAD_REQUEST' };
    }

    const role = isAdmin ? 'owner' : 'user';
    let updated;
    try {
      updated = await appendMessage(request.params.id, { role, text, screenshotId, uploader: request.user.email });
    } catch {
      // The write may have committed. Keep the attachment and do not send a notification.
      return reply.code(503).send({
        code: 'TICKET_REPLY_UNCONFIRMED', error: 'Could not confirm the reply was saved. Refresh the ticket before retrying.',
      });
    }

    if (!updated) {
      await discardTicketUpload(screenshotId, request.params.id).catch(() => {});
      return reply.code(404).send({ code: 'NOT_FOUND', error: 'Ticket not found' });
    }

    if (role === 'owner') {
      notifyTicketReply(updated.user_email, { ticketId: updated.id, subject: updated.subject, adminResponse: text, status: updated.status });
    } else {
      notifyAdminNewTicket({ ticketId: updated.id, userEmail: updated.user_email, subject: updated.subject, description: text });
    }

    return ticketForViewer(updated, request.user.role);
  });

  // ── PATCH /v1/tickets/:id — update ticket status / priority (admin) ────────
  fastify.patch('/v1/tickets/:id', {
    preHandler: requireAdmin,
    schema: {
      body: {
        type: 'object',
        minProperties: 1,
        properties: {
          status:         { type: 'string', enum: VALID_STATUSES },
          priority:       { type: 'string', enum: VALID_PRIORITIES },
          admin_notes:    { type: 'string', maxLength: 2000 },
          expected_admin_notes_version: {
            type: ['string', 'null'],
            pattern: '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$',
            maxLength: 36,
          },
        },
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    const { status, priority, admin_notes, expected_admin_notes_version } = request.body;
    const guarded = Object.hasOwn(request.body, 'expected_admin_notes_version');
    if (guarded && admin_notes === undefined) {
      return reply.code(400).send({ code: 'BAD_REQUEST', error: 'A note is required with a note version' });
    }
    const changes = { status, priority, admin_notes };
    let result;
    try {
      result = guarded
        ? await updateTicketWithNotesVersion(request.params.id, changes, expected_admin_notes_version)
        : await updateTicket(request.params.id, changes);
    } catch {
      return reply.code(503).send({ code: 'DB_UNAVAILABLE', error: 'Database unavailable' });
    }
    if (result?.status === 'conflict') {
      return reply.code(409).send({ code: 'TICKET_NOTE_CONFLICT', error: 'Private notes changed since you opened the editor. Reload and review before saving.' });
    }

    if (!result || result.status === 'missing') {
      reply.status(404);
      return { error: 'Ticket not found', id: request.params.id };
    }

    const { ticket: updated, statusChanged } = result;
    if (statusChanged && (status === 'resolved' || status === 'closed')) {
      notifyTicketClosed(updated.user_email, { ticketId: updated.id, subject: updated.subject, status });
    }

    writeAuditLog({
      actorEmail:  request.user.email,
      action:      'update_ticket',
      targetEmail: updated.user_email,
      meta:        { ticketId: updated.id, status, priority },
    });

    return updated;
  });

  // ── DELETE /v1/tickets/:id — delete ticket (owner only) ───────────────────
  fastify.delete('/v1/tickets/:id', {
    preHandler: requireOwner,
  }, async (request, reply) => {
    const deleted = await deleteTicket(request.params.id);

    if (!deleted) {
      reply.status(404);
      return { error: 'Ticket not found', id: request.params.id };
    }

    reply.status(204);
    return '';
  });
}
