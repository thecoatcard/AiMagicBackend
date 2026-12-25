import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/config.js', () => ({
  config: {
    emailApiSecret: 'test-secret',
    frontendEmailUrl: 'http://localhost:3000/api/email/send',
  },
}));

// Mock global fetch
const mockFetch = vi.fn();
global.fetch = mockFetch;

import { sendEmail } from '../../src/services/email.js';

describe('sendEmail()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should send email with correct payload', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      headers: { get: () => 'application/json' },
      json: () => Promise.resolve({ success: true }),
    });
    const result = await sendEmail('user@test.com', 'otp', { otp: '123456' });
    expect(mockFetch).toHaveBeenCalled();
    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toContain('/api/email/send');
    const body = JSON.parse(opts.body);
    expect(body.to).toBe('user@test.com');
    expect(body.template).toBe('otp');
    expect(body.data.otp).toBe('123456');
    expect(opts.signal).toBeInstanceOf(AbortSignal);
  });

  it('should throw on HTTP error response', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      headers: { get: () => 'application/json' },
      json: () => Promise.resolve({ error: 'Internal error' }),
    });
    await expect(sendEmail('user@test.com', 'otp', {})).rejects.toThrow('Internal error');
  });

  it('only labels known broker validation failures as rejected before sending', async () => {
    const response = (status, error) => ({
      ok: false, status, headers: { get: () => 'application/json' }, json: async () => ({ error }),
    });
    mockFetch.mockResolvedValueOnce(response(400, 'Invalid template data'))
      .mockResolvedValueOnce(response(502, 'Failed to send email'))
      .mockResolvedValueOnce(response(400, 'Unknown proxy error'));
    await expect(sendEmail('fixture@example.test', 'otp')).rejects.toMatchObject({
      deliveryOutcome: 'rejected_before_send',
    });
    await expect(sendEmail('fixture@example.test', 'otp')).rejects.not.toHaveProperty('deliveryOutcome');
    await expect(sendEmail('fixture@example.test', 'otp')).rejects.not.toHaveProperty('deliveryOutcome');
  });

  it('should fail clearly when emailApiSecret is empty', async () => {
    const { config } = await import('../../src/config.js');
    config.emailApiSecret = '';
    await expect(sendEmail('user@test.com', 'otp', {}))
      .rejects.toThrow('EMAIL_API_SECRET is not configured');
    expect(mockFetch).not.toHaveBeenCalled();
    config.emailApiSecret = 'test-secret'; // restore
  });

  it('should handle non-JSON response', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 502,
      headers: { get: () => 'text/html' },
      text: () => Promise.resolve('Bad Gateway'),
    });
    await expect(sendEmail('user@test.com', 'otp', {})).rejects.toThrow();
  });
});
it('email diagnostic never logs raw recipient, template or provider failure',async()=>{
 const log=vi.spyOn(console,'error').mockImplementation(()=>{});
 try{mockFetch.mockRejectedValueOnce(Error('PRIVATE-PROVIDER-RESPONSE'));
 await expect(sendEmail('private-recipient@example.invalid','PRIVATE-TEMPLATE')).rejects.toThrow('PRIVATE-PROVIDER-RESPONSE');
 expect(JSON.stringify(log.mock.calls)).not.toMatch(/private/i);
 }finally{log.mockRestore();}
});
