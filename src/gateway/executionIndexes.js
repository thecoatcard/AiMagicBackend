import { ensureAdmissionIndexes } from '../db/admissions.js';
import { ensureCredentialIndexes } from '../db/credentials.js';
import { ensureGatewayUsageEventIndexes } from '../db/gatewayUsageEvents.js';
import { ensureProviderAttemptIndexes } from '../db/providerAttempts.js';
import { ensureRetentionIndexes } from '../db/retentionIndexes.js';

let readiness;

/** Share the index gate between startup and the executor. */
export function ensureGatewayExecutionIndexes() {
  readiness ??= Promise.all([
    ensureAdmissionIndexes(),
    ensureCredentialIndexes(),
    ensureProviderAttemptIndexes(),
    ensureGatewayUsageEventIndexes(),
    ensureRetentionIndexes(),
  ]).catch(error => {
    readiness = undefined;
    throw error;
  });
  return readiness;
}
