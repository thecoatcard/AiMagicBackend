import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/services/email.js', () => ({ sendEmail: vi.fn().mockResolvedValue({}) }));
vi.mock('../../src/services/alertThrottle.js', () => ({
  deliverThrottledAlert: vi.fn(async (_key, _time, deliver) => deliver()),
}));
vi.mock('../../src/config.js', () => ({
  config: { ownerEmail: 'owner@test.com', emailApiSecret: 'fixture-secret' },
}));
vi.mock('../../src/redis/systemConfig.js', () => ({
  getSystemConfig: vi.fn().mockResolvedValue('1'),
}));

import { sendEmail } from '../../src/services/email.js';
import {
  notifyNewDeviceLogin,
  notifyAccountBlocked,
  notifyAdminNoKeys,
  notifyQuotaWarning,
  notifyTicketCreated,
} from '../../src/services/notifications.js';
import { getSystemConfig } from '../../src/redis/systemConfig.js';

describe('notifications', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSystemConfig.mockResolvedValue('1');
  });

  it('notifyNewDeviceLogin should send email', async () => {
    await notifyNewDeviceLogin('user@test.com');
    // fire-and-forget, give it a tick
    await new Promise(r => setTimeout(r, 10));
    expect(sendEmail).toHaveBeenCalledWith('user@test.com', 'newDeviceLogin', expect.any(Object));
  });

  it('notifyNewDeviceLogin should skip when email_security_enabled is 0', async () => {
    getSystemConfig.mockResolvedValue('0');
    await notifyNewDeviceLogin('user@test.com');
    await new Promise(r => setTimeout(r, 10));
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('notifyAccountBlocked should send email', async () => {
    await notifyAccountBlocked('user@test.com');
    await new Promise(r => setTimeout(r, 10));
    expect(sendEmail).toHaveBeenCalledWith('user@test.com', 'accountBlocked', expect.any(Object));
  });

  it('notifyTicketCreated should send email', async () => {
    await notifyTicketCreated('user@test.com', { ticketId: 't1', subject: 'Bug', priority: 'high', description: 'desc' });
    await new Promise(r => setTimeout(r, 10));
    expect(sendEmail).toHaveBeenCalledWith('user@test.com', 'ticketCreated', expect.any(Object));
  });

  it('notifyQuotaWarning should skip when under 80%', async () => {
    await notifyQuotaWarning('user@test.com', { used: 3, limit: 10, resetInSeconds: 3600 });
    await new Promise(r => setTimeout(r, 10));
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('records eligible admin alert types without changing throttle or suppressing notification attempts', async () => {
    const { config } = await import('../../src/config.js');
    const { incidentCorrelationShadow } = await import('../../src/gateway/incidentCorrelationShadow.js');
    const { deliverThrottledAlert } = await import('../../src/services/alertThrottle.js');
    const observe = vi.spyOn(incidentCorrelationShadow, 'observe').mockImplementationOnce(() => { throw new Error('offline'); });
    const prior = config.gatewayDecisionShadowEnabled;
    config.gatewayDecisionShadowEnabled = true;
    try {
      await notifyAdminNoKeys();
      expect(observe).toHaveBeenCalledExactlyOnceWith('adminNoKeys');
      expect(sendEmail).toHaveBeenCalledExactlyOnceWith('owner@test.com', 'adminNoKeys', {});
      deliverThrottledAlert.mockResolvedValueOnce({ status: 'suppressed' });
      await notifyAdminNoKeys();
      expect(observe).toHaveBeenCalledTimes(1);
      expect(sendEmail).toHaveBeenCalledTimes(1);
      await notifyNewDeviceLogin('user@test.com');
      expect(observe).toHaveBeenCalledTimes(1);
      expect(sendEmail).toHaveBeenCalledTimes(2);
    } finally {
      config.gatewayDecisionShadowEnabled = prior;
      observe.mockRestore();
    }
  });

  it('notifyAdminNoKeys should send to owner', async () => {
    await notifyAdminNoKeys();
    await new Promise(r => setTimeout(r, 10));
    expect(sendEmail).toHaveBeenCalledWith('owner@test.com', 'adminNoKeys', expect.any(Object));
  });

  it('should not throw or send when notification configuration is unavailable', async () => {
    getSystemConfig.mockRejectedValueOnce(new Error('redis unavailable'));

    await expect(notifyNewDeviceLogin('user@test.com')).resolves.toBeUndefined();
    expect(sendEmail).not.toHaveBeenCalled();
  });
});
it('notification diagnostic never includes raw configuration or provider exception',async()=>{
 const log=vi.spyOn(console,'warn').mockImplementation(()=>{});
 try{getSystemConfig.mockRejectedValueOnce(Error('PRIVATE-CONFIG-ERROR'));await notifyNewDeviceLogin('private-recipient@example.invalid');
 sendEmail.mockRejectedValueOnce(Error('PRIVATE-PROVIDER-ERROR'));await notifyNewDeviceLogin('private-recipient@example.invalid');await new Promise(r=>setTimeout(r,10));
 expect(log).toHaveBeenCalledTimes(2);expect(JSON.stringify(log.mock.calls)).not.toMatch(/private|email_security_enabled/i);
 }finally{log.mockRestore();}
});
