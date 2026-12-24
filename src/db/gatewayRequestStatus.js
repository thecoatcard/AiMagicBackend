import { getDb } from './client.js';

const READ_OPTIONS = { readConcern: { level: 'majority' }, readPreference: 'primary', maxTimeMS: 3000 };
const TERMINAL_STATES = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNRESOLVED']);

/**
 * Safe status of one gateway request, scoped to the caller's account,
 * installation and product. Another caller's request looks the same as a
 * missing one. No payload, payload hash, idempotency key or credential ID.
 */
export async function getGatewayRequestStatus({ requestId, accountEmail, installationId, product }) {
  const db = await getDb();
  const admission = await db.collection('gateway_requests').findOne({
    request_id: requestId,
    account_email: accountEmail.toLowerCase(),
    installation_id: installationId,
    product,
  }, {
    ...READ_OPTIONS,
    projection: { _id: 0, request_id: 1, state: 1, operation: 1, created_at: 1, updated_at: 1,recovery_version:1 },
  });
  if (!admission||admission.recovery_version!==undefined) return null;

  // Missing usage stays null: unknown usage is never reported as zero.
  const event = TERMINAL_STATES.has(admission.state) ? await db.collection('gateway_usage_events').findOne({
    request_id: requestId,
    account_email: accountEmail.toLowerCase(),
    product,
    status: admission.state,
    retry_planned: { $ne: true },
  }, { ...READ_OPTIONS, sort: { occurred_at: -1, _id: -1 }, projection: { _id: 0, usage: 1 } }) : null;
  return {
    request_id: admission.request_id,
    state: admission.state,
    operation: admission.operation,
    created_at: admission.created_at,
    updated_at: admission.updated_at,
    usage: event?.usage ?? null,
  };
}
