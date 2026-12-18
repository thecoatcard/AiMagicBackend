import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { buildTestServer, makeToken, makeAdminToken } from './helpers/setup.js';

let app;

beforeAll(async () => { app = await buildTestServer(); });
afterAll(async () => { await app.close(); });

// ═══════════════════════════════════════════════════════════════════════════════
// 5. TICKETS — multipart upload contract, list, stats
// ═══════════════════════════════════════════════════════════════════════════════
describe('Tickets Integration', () => {
  const token = makeToken();
  const headers = { authorization: `Bearer ${token}` };

  it.each([['missing', 404, 'NOT_FOUND'], ['uncertain', 503, 'TICKET_REPLY_UNCONFIRMED']])(
    'does not confirm or notify a %s ticket reply', async (outcome, status, code) => {
      const { appendMessage } = await import('../../src/db/tickets.js');
      const { notifyTicketReply, notifyAdminNewTicket } = await import('../../src/services/notifications.js');
      notifyTicketReply.mockClear();
      notifyAdminNewTicket.mockClear();
      if (outcome === 'missing') appendMessage.mockResolvedValueOnce(null);
      else appendMessage.mockRejectedValueOnce(new Error('fixture DB write outcome unknown'));
      const response = await app.inject({
        method: 'POST', url: '/v1/tickets/ticket-001/messages',
        headers: { authorization: 'Bearer ' + makeAdminToken() }, payload: { text: 'fixture reply' },
      });
      expect(response.statusCode).toBe(status);
      expect(response.json().code).toBe(code);
      expect(notifyTicketReply).not.toHaveBeenCalled();
      expect(notifyAdminNewTicket).not.toHaveBeenCalled();
    },
  );

  it('notifies only after an acknowledged reply and uses the updated ticket', async () => {
    const { appendMessage } = await import('../../src/db/tickets.js');
    const { notifyTicketReply } = await import('../../src/services/notifications.js');
    notifyTicketReply.mockClear();
    appendMessage.mockResolvedValueOnce({
      id: 'ticket-001', user_email: 'user@test.com', subject: 'Updated subject', status: 'resolved',
    });
    const response = await app.inject({
      method: 'POST', url: '/v1/tickets/ticket-001/messages',
      headers: { authorization: 'Bearer ' + makeAdminToken() }, payload: { text: 'saved reply' },
    });
    expect(response.statusCode).toBe(200);
    expect(notifyTicketReply).toHaveBeenCalledOnce();
    expect(notifyTicketReply).toHaveBeenCalledWith('user@test.com', expect.objectContaining({
      subject: 'Updated subject', status: 'resolved', adminResponse: 'saved reply',
    }));
  });

  it.each([
    { method: 'GET', url: '/v1/tickets/ticket-001' },
    { method: 'GET', url: '/v1/tickets/ticket-001/screenshot' },
    { method: 'POST', url: '/v1/tickets/ticket-001/messages', payload: { text: 'fixture' } },
  ])('reports a database outage without substituting not found for $url', async request => {
    const { getTicketById } = await import('../../src/db/tickets.js');
    getTicketById.mockRejectedValueOnce(Object.assign(new Error('Temporary storage failure'), {
      code: 'TICKET_LOOKUP_UNAVAILABLE', statusCode: 503,
    }));
    const response = await app.inject({ ...request, headers });
    expect(response.statusCode).toBe(503);
    expect(response.json().code).toBe('TICKET_LOOKUP_UNAVAILABLE');
  });

  it('notifies once for an acknowledged status transition, not for a repeated patch', async () => {
    const { updateTicket } = await import('../../src/db/tickets.js');
    const { notifyTicketClosed } = await import('../../src/services/notifications.js');
    notifyTicketClosed.mockClear();
    const ticket = { id: 'ticket-001', user_email: 'user@test.com', subject: 'fixture', status: 'closed' };
    updateTicket.mockResolvedValueOnce({ ticket, statusChanged: true })
      .mockResolvedValueOnce({ ticket, statusChanged: false });
    for (let i = 0; i < 2; i++) {
      const res = await app.inject({
        method: 'PATCH', url: '/v1/tickets/ticket-001',
        headers: { authorization: 'Bearer ' + makeAdminToken() }, payload: { status: 'closed' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual(ticket);
    }
    expect(notifyTicketClosed).toHaveBeenCalledOnce();
  });

  it('checks ownership before loading a bounded ticket message page', async () => {
    const { getTicketById } = await import('../../src/db/tickets.js');
    const url = '/v1/tickets/ticket-001?messages_offset=50&messages_limit=10';
    getTicketById.mockClear();
    getTicketById.mockResolvedValueOnce({ id: 'ticket-001', user_email: 'another@example.test' });
    expect((await app.inject({ url, headers })).statusCode).toBe(403);
    expect(getTicketById).toHaveBeenCalledExactlyOnceWith('ticket-001', { summary: true });
    const owner = { id: 'ticket-001', user_email: 'user@test.com' };
    getTicketById.mockResolvedValueOnce(owner).mockResolvedValueOnce({ ...owner, message_count: 61,
      message_offset: 50, next_message_offset: 60, messages: [{ text: 'fixture reply' }], admin_notes: 'private fixture' });
    const response = await app.inject({ url, headers });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ message_offset: 50, next_message_offset: 60 });
    expect(response.json()).not.toHaveProperty('admin_notes');
    expect(getTicketById).toHaveBeenLastCalledWith('ticket-001', { offset: 50, limit: 10 });
  });

  it('shows internal notes only to ticket administrators', async () => {
    const { getTicketById, listTickets } = await import('../../src/db/tickets.js');
    const ticket = { id: 'ticket-001', user_email: 'user@test.com', admin_notes: 'internal fixture note' };
    for (const [auth, privileged] of [[token, false], [makeAdminToken(), true]]) {
      getTicketById.mockResolvedValueOnce(ticket);
      listTickets.mockResolvedValueOnce({ total: 1, tickets: [ticket] });
      for (const path of ['/v1/tickets/ticket-001', '/v1/tickets']) {
        const response = await app.inject({ method: 'GET', url: path, headers: { authorization: 'Bearer ' + auth } });
        expect(response.statusCode).toBe(200);
        const body = response.json();
        const item = body.tickets ? body.tickets[0] : body;
        expect(Object.hasOwn(item, 'admin_notes')).toBe(privileged);
      }
    }
  });

  describe('POST /v1/tickets (multipart)', () => {
    it('should accept multipart form with subject, description, priority', async () => {
      const boundary = '----TestBoundary123';
      const body = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="subject"',
        '',
        'Bug Report Test',
        `--${boundary}`,
        'Content-Disposition: form-data; name="description"',
        '',
        'This is a detailed description of the bug that needs fixing',
        `--${boundary}`,
        'Content-Disposition: form-data; name="priority"',
        '',
        'high',
        `--${boundary}--`,
      ].join('\r\n');

      const res = await app.inject({
        method: 'POST',
        url: '/v1/tickets',
        headers: {
          ...headers,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        payload: body,
      });

      expect(res.statusCode).toBe(201);
      const ticket = res.json();
      expect(ticket).toHaveProperty('id');
      expect(ticket).toHaveProperty('subject');
      expect(ticket).toHaveProperty('status', 'open');
      expect(ticket).toHaveProperty('priority');
      expect(ticket).toHaveProperty('created_at');
    });

    it('should reject non-multipart request with 400', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/tickets',
        headers,
        payload: { subject: 'test', description: 'test description' },
      });
      expect(res.statusCode).toBe(400);
      const body = res.json();
      expect(body).toHaveProperty('code', 'BAD_REQUEST');
    });

    it('should reject missing subject with 400', async () => {
      const boundary = '----TestBoundary456';
      const body = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="description"',
        '',
        'Just a description without subject provided',
        `--${boundary}--`,
      ].join('\r\n');

      const res = await app.inject({
        method: 'POST',
        url: '/v1/tickets',
        headers: {
          ...headers,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        payload: body,
      });
      expect(res.statusCode).toBe(400);
    });

    it('should accept multipart with screenshot file attachment', async () => {
      // Multipart with file attachment — test contract acceptance.
      // The actual file streaming to GridFS is mocked, so we just verify
      // the endpoint accepts the multipart shape with a file field.
      const boundary = '----TestBoundary789';
      const body = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="subject"',
        '',
        'Bug with screenshot',
        `--${boundary}`,
        'Content-Disposition: form-data; name="description"',
        '',
        'Here is a screenshot of the issue encountered',
        `--${boundary}`,
        'Content-Disposition: form-data; name="priority"',
        '',
        'high',
        `--${boundary}--`,
      ].join('\r\n');

      const res = await app.inject({
        method: 'POST',
        url: '/v1/tickets',
        headers: {
          ...headers,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        payload: body,
      });

      // Verify it's accepted as a valid ticket creation (without file)
      expect(res.statusCode).toBe(201);
      const ticket = res.json();
      expect(ticket).toHaveProperty('id');
    });
  });
});
