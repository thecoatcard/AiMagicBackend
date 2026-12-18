import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  readRequest: vi.fn(),
  readAttempt: vi.fn(),
  readEvent: vi.fn(),
  getDb: vi.fn(),
  finishProviderAttempt: vi.fn(),
  transitionAdmission: vi.fn(),
  expireRetry: vi.fn(),
  finalizeGatewayReservation: vi.fn(),
  releaseGatewayCredential: vi.fn(),
}));

vi.mock('../../src/db/client.js', () => ({ getDb: mocks.getDb }));
vi.mock('../../src/db/admissions.js', async importOriginal => ({
  ...await importOriginal(),
  transitionAdmission: mocks.transitionAdmission,
  expireGatewayRetryPlan: mocks.expireRetry,
}));
vi.mock('../../src/db/providerAttempts.js', async importOriginal => ({
  ...await importOriginal(),
  finishProviderAttempt: mocks.finishProviderAttempt,
}));
vi.mock('../../src/redis/gatewayReservation.js', () => ({
  finalizeGatewayReservation: mocks.finalizeGatewayReservation,
}));
vi.mock('../../src/db/credentials.js', () => ({
  releaseGatewayCredential: mocks.releaseGatewayCredential,
}));

import { reconcileGatewayRequest } from '../../src/gateway/reconcileGatewayRequest.js';

const requestId = '00000000-0000-4000-8000-000000000001';
const attemptId = '00000000-0000-4000-8000-000000000002';
const credentialId = '00000000-0000-4000-8000-000000000003';
const leaseToken = '00000000-0000-4000-8000-000000000004';
const credentialLeaseToken = '00000000-0000-4000-8000-000000000005';
const request = {
  request_id: requestId,
  account_email: 'fixture@example.test',
  product: 'web',
  operation: 'generate',
  installation_id: 'fixture-installation',
  reservation_lease_token: leaseToken,
  state: 'DISPATCHING',
};
const attempt = {
  request_id: requestId, attempt_number: 1, attempt_id: attemptId, credential_id: credentialId, state: 'STARTED',
  credential_lease_token: credentialLeaseToken,
};
const event = {
  _id: `attempt-final:${attemptId}`,
  request_id: requestId,
  attempt_id: attemptId,
  credential_id: credentialId,
  account_email: request.account_email,
  product: request.product,
  operation: request.operation,
  status: 'SUCCEEDED',
};
const durableRead = { readConcern: { level: 'majority' }, readPreference: 'primary' };

beforeEach(() => {
  vi.resetAllMocks();
  const collections = {
    gateway_requests: { findOne: mocks.readRequest },
    gateway_provider_attempts: { findOne: mocks.readAttempt },
    gateway_usage_events: { findOne: mocks.readEvent },
  };
  mocks.getDb.mockResolvedValue({
    collection(name) {
      if (!collections[name]) throw new Error('Unexpected collection');
      return collections[name];
    },
  });
  mocks.readRequest.mockResolvedValue(request);
  mocks.readAttempt.mockResolvedValue(attempt);
  mocks.readEvent.mockResolvedValue(event);
  mocks.finishProviderAttempt.mockImplementation(async ({ state }) => ({
    status: 'finished', attempt: { ...attempt, state },
  }));
  mocks.transitionAdmission.mockImplementation(async ({ to }) => ({
    status: 'transitioned', admission: { ...request, state: to },
  }));
  mocks.finalizeGatewayReservation.mockResolvedValue(true);
  mocks.releaseGatewayCredential.mockResolvedValue(true);
});

describe('reconcileGatewayRequest', () => {
  it('records an expired and still-unclaimed retry as unresolved without making provider or lease decisions', async () => {
    mocks.readRequest.mockResolvedValueOnce({ ...request, retry_plan: {
      state: 'pending', token: leaseToken, expires_at: new Date(0),
    } });
    mocks.expireRetry.mockResolvedValueOnce({ status: 'transitioned' });
    await expect(reconcileGatewayRequest(requestId)).resolves.toEqual({
      status: 'reconciled', requestId, state: 'UNRESOLVED', reason: 'retry_plan_expired', leaseReleased: false,
    });
    expect(mocks.expireRetry).toHaveBeenCalledExactlyOnceWith({ requestId, token: leaseToken });
    expect(mocks.readAttempt).not.toHaveBeenCalled();
    expect(mocks.finalizeGatewayReservation).not.toHaveBeenCalled();
    expect(mocks.releaseGatewayCredential).not.toHaveBeenCalled();
  });

  it('flags old unfenced evidence without settling the request', async () => {
    mocks.readEvent.mockResolvedValueOnce({ ...event, retry_planned: true, status: 'FAILED', occurred_at: new Date(0) });
    await expect(reconcileGatewayRequest(requestId)).resolves.toEqual({ status: 'review_required', requestId });
    expect(mocks.transitionAdmission).not.toHaveBeenCalled();
    expect(mocks.expireRetry).not.toHaveBeenCalled();
  });

  it('repairs both MongoDB writes from the final event, then releases the exact lease', async () => {
    await expect(reconcileGatewayRequest(requestId)).resolves.toEqual({
      status: 'reconciled', requestId, state: 'SUCCEEDED',
      reservationReleased: true, credentialReleased: true, leaseReleased: true,
    });
    expect(mocks.readRequest).toHaveBeenCalledWith({ request_id: requestId }, durableRead);
    expect(mocks.readAttempt).toHaveBeenCalledWith({ request_id: requestId }, { ...durableRead, sort: { attempt_number: -1 } });
    expect(mocks.readEvent).toHaveBeenCalledWith({ _id: event._id }, durableRead);
    expect(mocks.finishProviderAttempt).toHaveBeenCalledWith({ requestId, attemptNumber: 1, state: 'SUCCEEDED' });
    expect(mocks.transitionAdmission).toHaveBeenCalledWith({ requestId, from: 'DISPATCHING', to: 'SUCCEEDED' });
    expect(mocks.finalizeGatewayReservation).toHaveBeenCalledWith({
      reservationId: requestId,
      accountEmail: request.account_email,
      product: request.product,
      installationId: request.installation_id,
      leaseToken,
    });
    expect(mocks.releaseGatewayCredential).toHaveBeenCalledWith({
      credentialId, leaseToken: credentialLeaseToken, product: request.product,
    });
    expect(mocks.finishProviderAttempt.mock.invocationCallOrder[0]).toBeLessThan(mocks.transitionAdmission.mock.invocationCallOrder[0]);
    expect(mocks.transitionAdmission.mock.invocationCallOrder[0]).toBeLessThan(mocks.finalizeGatewayReservation.mock.invocationCallOrder[0]);
    expect(mocks.transitionAdmission.mock.invocationCallOrder[0]).toBeLessThan(mocks.releaseGatewayCredential.mock.invocationCallOrder[0]);
  });

  it('does not start another settlement write after shutdown during an acknowledged write', async () => {
    const controller = new AbortController();
    mocks.finishProviderAttempt.mockImplementationOnce(async () => {
      controller.abort();
      return { status: 'finished', attempt: { ...attempt, state: 'SUCCEEDED' } };
    });
    await expect(reconcileGatewayRequest(requestId, { signal: controller.signal })).resolves.toEqual({
      status: 'cancelled', requestId,
    });
    expect(mocks.finishProviderAttempt).toHaveBeenCalledOnce();
    expect(mocks.transitionAdmission).not.toHaveBeenCalled();
    expect(mocks.finalizeGatewayReservation).not.toHaveBeenCalled();
    expect(mocks.releaseGatewayCredential).not.toHaveBeenCalled();
  });

  it('repairs an event-first partial write without changing its recorded usage', async () => {
    const recorded = { ...event, usage: { source: 'observed', input_tokens: 7 } };
    mocks.readEvent.mockResolvedValue(recorded);

    await expect(reconcileGatewayRequest(requestId)).resolves.toMatchObject({ status: 'reconciled', state: 'SUCCEEDED' });
    expect(mocks.finishProviderAttempt).toHaveBeenCalledWith({ requestId, attemptNumber: 1, state: 'SUCCEEDED' });
    expect(mocks.readEvent).toHaveBeenCalledOnce();
  });

  it('does not infer a missing event from an already terminal attempt', async () => {
    mocks.readAttempt.mockResolvedValue({ ...attempt, state: 'SUCCEEDED' });
    mocks.readEvent.mockResolvedValue(null);

    await expect(reconcileGatewayRequest(requestId)).resolves.toEqual({ status: 'not_ready', requestId });
    expect(mocks.finishProviderAttempt).not.toHaveBeenCalled();
    expect(mocks.transitionAdmission).not.toHaveBeenCalled();
    expect(mocks.finalizeGatewayReservation).not.toHaveBeenCalled();
  });

  it('rechecks a competing terminal write on each CAS and can complete cleanup', async () => {
    mocks.finishProviderAttempt.mockResolvedValue({ status: 'not_found_or_already_finished' });
    mocks.readAttempt.mockResolvedValueOnce(attempt).mockResolvedValue({ ...attempt, state: 'SUCCEEDED' });
    mocks.transitionAdmission.mockResolvedValue({ status: 'not_found_or_state_changed' });
    mocks.readRequest.mockResolvedValueOnce(request).mockResolvedValue({ ...request, state: 'SUCCEEDED' });
    mocks.finalizeGatewayReservation.mockResolvedValue(false);

    await expect(reconcileGatewayRequest(requestId)).resolves.toEqual({
      status: 'reconciled', requestId, state: 'SUCCEEDED',
      reservationReleased: false, credentialReleased: true, leaseReleased: false,
    });
    expect(mocks.readAttempt).toHaveBeenCalledTimes(2);
    expect(mocks.readRequest).toHaveBeenCalledTimes(2);
  });

  it('retries only cleanup when both durable states already match', async () => {
    mocks.readAttempt.mockResolvedValue({ ...attempt, state: 'FAILED' });
    mocks.readRequest.mockResolvedValue({ ...request, state: 'FAILED' });
    mocks.readEvent.mockResolvedValue({ ...event, status: 'FAILED' });
    mocks.finalizeGatewayReservation.mockRejectedValue(new Error('redis offline'));

    await expect(reconcileGatewayRequest(requestId)).resolves.toEqual({
      status: 'reconciled', requestId, state: 'FAILED',
      reservationReleased: false, credentialReleased: true, leaseReleased: false,
    });
    expect(mocks.finishProviderAttempt).not.toHaveBeenCalled();
    expect(mocks.transitionAdmission).not.toHaveBeenCalled();
    expect(mocks.releaseGatewayCredential).toHaveBeenCalledOnce();
  });

  it('keeps a known outcome when Mongo credential cleanup fails', async () => {
    mocks.releaseGatewayCredential.mockRejectedValue(new Error('mongo offline'));

    await expect(reconcileGatewayRequest(requestId)).resolves.toEqual({
      status: 'reconciled', requestId, state: 'SUCCEEDED',
      reservationReleased: true, credentialReleased: false, leaseReleased: false,
    });
    expect(mocks.finalizeGatewayReservation).toHaveBeenCalledOnce();
  });

  it('does not claim Mongo released a lease if the matching token updated no record', async () => {
    mocks.releaseGatewayCredential.mockResolvedValue(false);

    await expect(reconcileGatewayRequest(requestId)).resolves.toEqual({
      status: 'reconciled', requestId, state: 'SUCCEEDED',
      reservationReleased: true, credentialReleased: false, leaseReleased: false,
    });
    expect(mocks.releaseGatewayCredential).toHaveBeenCalledExactlyOnceWith({
      credentialId, leaseToken: credentialLeaseToken, product: request.product,
    });
    expect(mocks.finalizeGatewayReservation).toHaveBeenCalledOnce();
  });

  it.each([undefined, null, '', 'invalid'])('skips Mongo cleanup without an exact credential token (%s)', async credential_lease_token => {
    const stored = { ...attempt, credential_lease_token };
    mocks.readAttempt.mockResolvedValue(stored);
    mocks.finishProviderAttempt.mockResolvedValue({
      status: 'finished', attempt: { ...stored, state: 'SUCCEEDED' },
    });

    await expect(reconcileGatewayRequest(requestId)).resolves.toEqual({
      status: 'reconciled', requestId, state: 'SUCCEEDED',
      reservationReleased: true, credentialReleased: false, leaseReleased: false,
    });
    expect(mocks.releaseGatewayCredential).not.toHaveBeenCalled();
  });

  it('persists a recorded unresolved outcome and leaves its lease to expire', async () => {
    mocks.readEvent.mockResolvedValue({ ...event, status: 'UNRESOLVED' });

    await expect(reconcileGatewayRequest(requestId)).resolves.toEqual({
      status: 'reconciled', requestId, state: 'UNRESOLVED',
      reservationReleased: false, credentialReleased: false, leaseReleased: false,
    });
    expect(mocks.finishProviderAttempt).toHaveBeenCalledWith({ requestId, attemptNumber: 1, state: 'UNRESOLVED' });
    expect(mocks.transitionAdmission).toHaveBeenCalledWith({ requestId, from: 'DISPATCHING', to: 'UNRESOLVED' });
    expect(mocks.finalizeGatewayReservation).not.toHaveBeenCalled();
    expect(mocks.releaseGatewayCredential).not.toHaveBeenCalled();
  });

  it('uses the latest attempt after a retry instead of the first failed attempt', async () => {
    const latest = { ...attempt, attempt_number: 2, attempt_id: '00000000-0000-4000-8000-000000000006' };
    mocks.readAttempt.mockResolvedValue(latest);
    mocks.readEvent.mockResolvedValue({ ...event, _id: `attempt-final:${latest.attempt_id}`, attempt_id: latest.attempt_id });
    mocks.finishProviderAttempt.mockResolvedValue({ status: 'finished', attempt: { ...latest, state: 'SUCCEEDED' } });

    await expect(reconcileGatewayRequest(requestId)).resolves.toMatchObject({ status: 'reconciled', state: 'SUCCEEDED' });
    expect(mocks.finishProviderAttempt).toHaveBeenCalledWith({ requestId, attemptNumber: 2, state: 'SUCCEEDED' });
  });

  it('does not finalize a failed attempt while its recorded retry is pending', async () => {
    mocks.readEvent.mockResolvedValue({ ...event, status: 'FAILED', retry_planned: true });
    await expect(reconcileGatewayRequest(requestId)).resolves.toEqual({ status: 'not_ready', requestId });
    expect(mocks.transitionAdmission).not.toHaveBeenCalled();
  });

  it.each([
    ['missing request', 'readRequest', null, 'not_found'],
    ['reservation pending', 'readRequest', { ...request, state: 'RESERVED' }, 'not_ready'],
    ['missing attempt', 'readAttempt', null, 'not_ready'],
    ['missing event', 'readEvent', null, 'not_ready'],
    ['wrong attempt id', 'readEvent', { ...event, attempt_id: credentialId }, 'inconsistent'],
    ['wrong credential id', 'readEvent', { ...event, credential_id: leaseToken }, 'inconsistent'],
    ['missing durable credential id', 'readAttempt', { ...attempt, credential_id: undefined }, 'inconsistent'],
    ['wrong account', 'readEvent', { ...event, account_email: 'different@example.test' }, 'inconsistent'],
    ['wrong product', 'readEvent', { ...event, product: 'flow' }, 'inconsistent'],
    ['wrong operation', 'readEvent', { ...event, operation: 'embed' }, 'inconsistent'],
    ['conflicting terminal attempt', 'readAttempt', { ...attempt, state: 'FAILED' }, 'inconsistent'],
    ['conflicting terminal request', 'readRequest', { ...request, state: 'FAILED' }, 'inconsistent'],
  ])('does not write when it sees %s', async (_description, reader, document, status) => {
    mocks[reader].mockResolvedValue(document);

    await expect(reconcileGatewayRequest(requestId)).resolves.toEqual({ status, requestId });
    expect(mocks.finishProviderAttempt).not.toHaveBeenCalled();
    expect(mocks.transitionAdmission).not.toHaveBeenCalled();
    expect(mocks.finalizeGatewayReservation).not.toHaveBeenCalled();
    expect(mocks.releaseGatewayCredential).not.toHaveBeenCalled();
  });

  it('does not release a changed credential token from a competing attempt CAS', async () => {
    mocks.finishProviderAttempt.mockResolvedValue({ status: 'not_found_or_already_finished' });
    mocks.readAttempt.mockResolvedValueOnce(attempt)
      .mockResolvedValue({ ...attempt, state: 'SUCCEEDED', credential_lease_token: leaseToken });

    await expect(reconcileGatewayRequest(requestId)).resolves.toEqual({ status: 'inconsistent', requestId });
    expect(mocks.transitionAdmission).not.toHaveBeenCalled();
    expect(mocks.finalizeGatewayReservation).not.toHaveBeenCalled();
    expect(mocks.releaseGatewayCredential).not.toHaveBeenCalled();
  });

  it('does not advance or release when the winning attempt CAS is not majority visible', async () => {
    mocks.finishProviderAttempt.mockResolvedValue({ status: 'not_found_or_already_finished' });

    await expect(reconcileGatewayRequest(requestId)).resolves.toEqual({ status: 'not_ready', requestId });
    expect(mocks.transitionAdmission).not.toHaveBeenCalled();
    expect(mocks.finalizeGatewayReservation).not.toHaveBeenCalled();
    expect(mocks.releaseGatewayCredential).not.toHaveBeenCalled();
  });

  it('preserves evidence and hides storage details after a failed request write', async () => {
    mocks.transitionAdmission.mockRejectedValue(new Error('fixture internal MongoDB error'));

    await expect(reconcileGatewayRequest(requestId)).resolves.toEqual({ status: 'unavailable', requestId });
    expect(mocks.finishProviderAttempt).toHaveBeenCalledOnce();
    expect(mocks.finalizeGatewayReservation).not.toHaveBeenCalled();
    expect(mocks.releaseGatewayCredential).not.toHaveBeenCalled();
  });

  it('rejects invalid identifiers before reading MongoDB', async () => {
    await expect(reconcileGatewayRequest('invalid')).rejects.toThrow('requestId must be a UUID');
    expect(mocks.getDb).not.toHaveBeenCalled();
  });
});
