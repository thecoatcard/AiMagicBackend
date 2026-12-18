/**
 * Notification dispatch layer. (Updated to call Frontend Email API)
 *
 * All exports are fire-and-forget — they never throw.
 * Call them after a successful DB write; don't await them on the hot path.
 */

import { sendEmail } from './email.js';
import { deliverThrottledAlert } from './alertThrottle.js';
import { config } from '../config.js';
import { getSystemConfig } from '../redis/systemConfig.js';
import { incidentCorrelationShadow } from '../gateway/incidentCorrelationShadow.js';
import { deliverScheduledSummary } from './scheduledDailySummary.js';

// ─── helpers ─────────────────────────────────────────────────────────────────

function fire(promise) {
  Promise.resolve(promise).catch(err => {
    console.warn('[notifications] Failed to send notification:', err.message);
  });
}

function send(to, template, data = {}) {
  fire(sendEmail(to, template, data));
}

function sendAdmin(template, data = {}) {
  try { if (config.ownerEmail && config.gatewayDecisionShadowEnabled) incidentCorrelationShadow.observe(template); }
  catch { /* Shadow clustering never suppresses an alert. */ }
  if (!config.ownerEmail) return; // no owner configured — skip silently
  send(config.ownerEmail, template, data);
}

function sendThrottled(to, key, ttlSeconds, template, data, admin = false) {
  if (!to || !config.emailApiSecret) return;
  void deliverThrottledAlert(key, ttlSeconds, () => {
    try { if (admin && config.gatewayDecisionShadowEnabled) incidentCorrelationShadow.observe(template); }
    catch { /* Advisory observations do not decide whether an alert sends. */ }
    return sendEmail(to, template, data);
  }).catch(() => {
    console.warn('[notifications] Alert delivery not started because its receipt could not be confirmed');
  });
}

async function notificationEnabled(key) {
  try {
    return await getSystemConfig(key) !== '0';
  } catch (err) {
    console.warn(`[notifications] Failed to read ${key}:`, err.message);
    return false;
  }
}

// ─── USER NOTIFICATIONS ───────────────────────────────────────────────────────

/** Sent when a new device/session signs in, to the previous session's owner. */
export async function notifyNewDeviceLogin(email) {
  if (!await notificationEnabled('email_security_enabled')) return;
  send(email, 'newDeviceLogin', { email });
}

/** Sent when a user is kicked out because their account signed in elsewhere. */
export async function notifySessionInvalidated(email) {
  if (!await notificationEnabled('email_security_enabled')) return;
  send(email, 'sessionInvalidated', { email });
}

/** Sent when a user is blocked by an admin. */
export async function notifyAccountBlocked(email) {
  if (!await notificationEnabled('email_status_enabled')) return;
  send(email, 'accountBlocked', { email });
}

/** Sent when a user is unblocked by an admin. */
export async function notifyAccountUnblocked(email) {
  if (!await notificationEnabled('email_status_enabled')) return;
  send(email, 'accountUnblocked', { email });
}

/**
 * Sent when an admin changes a user's plan.
 */
export async function notifyPlanChanged(email, { oldPlan, newPlan, newLimit, expiresAt }, { confirmDispatch = false } = {}) {
  const enabled = confirmDispatch
    ? await getSystemConfig('email_status_enabled') !== '0'
    : await notificationEnabled('email_status_enabled');
  if (!enabled) return;
  const PLAN_ORDER = ['free', 'premium'];
  const isUpgrade = PLAN_ORDER.indexOf(newPlan) > PLAN_ORDER.indexOf(oldPlan);
  const data = { email, oldPlan, newPlan, newLimit, isUpgrade, expiresAt };
  if (confirmDispatch) await sendEmail(email, 'planChanged', data);
  else send(email, 'planChanged', data);
}

/**
 * Sent to the user when their ticket is successfully created.
 */
export async function notifyTicketCreated(email, { ticketId, subject, priority, description }) {
  if (!await notificationEnabled('email_tickets_enabled')) return;
  send(email, 'ticketCreated', { email, ticketId, subject, priority, description });
}

/**
 * Sent to the user when an admin posts a response to their ticket.
 */
export async function notifyTicketReply(email, { ticketId, subject, adminResponse, status }) {
  if (!await notificationEnabled('email_tickets_enabled')) return;
  send(email, 'ticketReply', { ticketId, subject, adminResponse, status });
}

/**
 * Sent to the user when their ticket is resolved or closed.
 */
export async function notifyTicketClosed(email, { ticketId, subject, status }) {
  if (!await notificationEnabled('email_tickets_enabled')) return;
  send(email, 'ticketClosed', { ticketId, subject, status });
}

/**
 * Sent when a user hits 80% or 100% of their daily quota.
 */
export async function notifyQuotaWarning(email, { used, limit, resetInSeconds }) {
  if (!await notificationEnabled('email_quota_enabled')) return;

  const percent = Math.floor((used / limit) * 100);
  if (percent < 80) return;

  const level = percent >= 100 ? '100' : '80';
  const throttleKey = `alert:quota:${email}:${level}`;
  const ttlS = Math.min(resetInSeconds > 0 ? resetInSeconds : 86400, 86400);

  sendThrottled(email, throttleKey, ttlS, 'quotaWarning', { used, limit, percent, resetInSeconds });
}

// ─── ADMIN NOTIFICATIONS ──────────────────────────────────────────────────────

/**
 * Sent to the owner when a new support ticket is created.
 */
export async function notifyAdminNewTicket(opts) {
  if (!await notificationEnabled('email_tickets_enabled')) return;
  sendAdmin('adminNewTicket', opts);
}

/**
 * Sent when getKey() returns null — all keys are on cooldown or disabled.
 */
export async function notifyAdminNoKeys() {
  if (!await notificationEnabled('email_admin_alerts_enabled')) return;
  sendThrottled(config.ownerEmail, 'alert:no_keys', 600, 'adminNoKeys', {}, true);
}

/**
 * Sent when the failure rate exceeds a threshold.
 */
export async function notifyAdminHighFailureRate(opts) {
  if (!await notificationEnabled('email_admin_alerts_enabled')) return;
  sendThrottled(config.ownerEmail, 'alert:high_failure_rate', 900, 'adminHighFailureRate', opts, true);
}

/**
 * Sent when the queue backlog exceeds a threshold.
 */
export async function notifyAdminQueueBacklog(opts) {
  if (!await notificationEnabled('email_admin_alerts_enabled')) return;
  sendThrottled(config.ownerEmail, 'alert:queue_backlog', 900, 'adminQueueBacklog', opts, true);
}

/**
 * Sent when a BullMQ job permanently fails.
 */
export async function notifyAdminWorkerFailure(opts) {
  if (!await notificationEnabled('email_admin_alerts_enabled')) return;
  sendAdmin('adminWorkerFailure', opts);
}

/**
 * Sent when a key is disabled.
 */
export async function notifyAdminKeyDisabled(opts) {
  if (!await notificationEnabled('email_admin_alerts_enabled')) return;
  const { maskedKey } = opts;
  sendThrottled(config.ownerEmail, `alert:key_disabled:${maskedKey}`, 3600, 'adminKeyDisabled', opts, true);
}

/**
 * Sent when a key accumulates many 429 responses.
 */
export async function notifyAdminKeyHighRateLimit(opts) {
  if (!await notificationEnabled('email_admin_alerts_enabled')) return;
  const { maskedKey } = opts;
  sendThrottled(config.ownerEmail, `alert:key_429:${maskedKey}`, 1800, 'adminKeyHighRateLimit', opts, true);
}

/**
 * Sent when the active key pool drops below a threshold.
 */
export async function notifyAdminKeyPoolLow(opts) {
  if (!await notificationEnabled('email_admin_alerts_enabled')) return;
  sendThrottled(config.ownerEmail, 'alert:key_pool_low', 1800, 'adminKeyPoolLow', opts, true);
}

/** Periodic summaries share a durable day receipt across application replicas. */
export async function notifyAdminScheduledDailySummary(day, collect) {
  if (!config.ownerEmail || !config.emailApiSecret || !await notificationEnabled('email_admin_alerts_enabled')) {
    return { status: 'disabled' };
  }
  return deliverScheduledSummary({
    day, collect,
    deliver: async data => {
      try { if (config.gatewayDecisionShadowEnabled) incidentCorrelationShadow.observe('adminDailySummary'); }
      catch { /* Advisory observations cannot change delivery. */ }
      return sendEmail(config.ownerEmail, 'adminDailySummary', data);
    },
  });
}

/** Explicit manual resend remains an owner action distinct from the schedule. */
export async function notifyAdminDailySummary(opts) {
  if (!await notificationEnabled('email_admin_alerts_enabled')) return;
  sendAdmin('adminDailySummary', opts);
}
