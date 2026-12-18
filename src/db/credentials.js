import { randomUUID } from 'node:crypto';
import { getCredentialKeyProvider } from '../credentials/keyProvider.js';
import { createCredentialRecord, decryptCredentialMaterial, rewrapCredentialDataKey } from '../credentials/envelope.js';
import { getDb } from './client.js';
import { SHARED_PROVIDER_PRODUCT, SHARED_PROVIDER_PRODUCTS } from '../gateway/sharedPoolProducts.js';

const COLLECTION = 'credentials';
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const PRODUCT = /^[a-z][a-z0-9_-]{0,63}$/;
const MAJORITY_WRITE = { writeConcern: { w: 'majority' } };
const MAJORITY_PRIMARY = { readConcern: { level: 'majority' }, readPreference: 'primary' };
const LEASE_EXPIRY = '$gateway_lease.expires_at';

function requireId(value, name) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 100) throw new TypeError(`${name} is required`);
  return value;
}

function requireUuid(value, name) {
  if (typeof value !== 'string' || !UUID.test(value)) throw new TypeError(`${name} must be a UUID`);
  return value.toLowerCase();
}

function requireProduct(product) {
  if (typeof product !== 'string' || !PRODUCT.test(product)) {
    throw new TypeError('product must be a normalized label');
  }
  return product;
}

// The original default pool predates Coatcard. Match the complete set only,
// regardless of ordering. Keep narrower assignments and stored scopes intact.
const ORIGINAL_POOL = ['web', 'flow', 'dictation', 'interview', 'api'];

function productScope(product) {
  const base = {
    owner: 'platform',
    kind: 'provider_api_key',
    state: 'active',
    quarantined: { $ne: true },
  };
  if (product === 'coatcard') {
    return {
      ...base,
      $or: [
        { 'scope.products': { $type: 'array', $eq: product } },
        { 'scope.products': { $all: ORIGINAL_POOL, $size: ORIGINAL_POOL.length } },
      ],
    };
  }
  return {
    ...base,
    'scope.products': product === SHARED_PROVIDER_PRODUCT
      ? { $type: 'array', $in: SHARED_PROVIDER_PRODUCTS }
      : { $type: 'array', $eq: requireProduct(product) },
  };
}

// Keys picked for new work also skip a key that is cooling after a provider 429.
// Lease checks on a key already held keep using productScope() only.
function selectableScope(product) {
  return { ...productScope(product), gateway_cooldown_until: { $not: { $gt: new Date() } } };
}

function leaseIdentity({ credentialId, leaseToken, product }) {
  return {
    credential_id: requireUuid(credentialId, 'credentialId'),
    'gateway_lease.token': requireUuid(leaseToken, 'leaseToken'),
    'gateway_lease.product': requireProduct(product),
  };
}

function liveLeaseFilter(lease) {
  return {
    ...productScope(lease.product),
    ...leaseIdentity(lease),
    $expr: { $and: [
      { $eq: [{ $type: LEASE_EXPIRY }, 'date'] },
      { $gt: [LEASE_EXPIRY, '$$NOW'] },
    ] },
  };
}

/**
 * Stores a provider credential only as an envelope-encrypted record. Callers
 * must never log, return, queue, or cache `material` outside an executor.
 */
export async function createEncryptedCredential({ material, owner = 'platform', scope = {} }, { keyProvider = getCredentialKeyProvider() } = {}) {
  const record = await createCredentialRecord({ material, owner, scope, keyProvider });
  await (await getDb()).collection(COLLECTION).insertOne(record);
  return record;
}

/**
 * Stores a staged provider credential dedicated to the legacy key pool.
 * Uses state: 'staged' and an empty scope so it is never leased by the AI gateway.
 */
export async function createEncryptedLegacyCredential({ material, lastTest = null }, { keyProvider = getCredentialKeyProvider() } = {}) {
  const record = await createCredentialRecord({ material, owner: 'platform', scope: {}, keyProvider });
  record.state = 'staged';
  record.legacy_state = {
    status: 'active',
    cooldown_until: null,
    quarantine_reason: null,
    ...(lastTest && { last_test: lastTest }),
  };
  await (await getDb()).collection(COLLECTION).insertOne(record, MAJORITY_WRITE);
  return record;
}

/**
 * Attaches active legacy_state to an existing non-quarantined credential
 * without changing its top-level gateway state or product scope.
 */
export async function attachLegacyStateToCredential({ credentialId, lastTest = null }) {
  const id = requireUuid(credentialId, 'credentialId');
  const result = await (await getDb()).collection(COLLECTION).updateOne(
    { credential_id: id, quarantined: { $ne: true }, state: { $in: ['staged', 'active'] } },
    {
      $set: {
        'legacy_state.status': 'active',
        'legacy_state.cooldown_until': null,
        'legacy_state.quarantine_reason': null,
        ...(lastTest && { 'legacy_state.last_test': lastTest }),
        updated_at: new Date(),
      },
      $unset: { 'legacy_state.last_reason': '', legacy_removed_at: '' },
    },
    MAJORITY_WRITE,
  );
  if (result?.acknowledged !== true) throw new Error('Legacy credential update was not acknowledged');
  return result.modifiedCount === 1;
}

/**
 * Promotes a staged legacy credential into active Shared AI gateway service.
 */
export async function promoteStagedCredentialToGateway({ credentialId, products }) {
  const id = requireUuid(credentialId, 'credentialId');
  const normalizedProducts = [...new Set(products.map(requireProduct))];
  const result = await (await getDb()).collection(COLLECTION).updateOne(
    { credential_id: id, state: 'staged', quarantined: { $ne: true } },
    {
      $set: {
        state: 'active',
        'scope.products': normalizedProducts,
        updated_at: new Date(),
      },
    },
    MAJORITY_WRITE,
  );
  if (result?.acknowledged !== true) throw new Error('Gateway credential promotion was not acknowledged');
  return result.modifiedCount === 1;
}

/** Counts active platform provider credentials, read from the majority primary. */
export async function countActiveGatewayCredentials() {
  return (await getDb()).collection(COLLECTION).countDocuments(
    { owner: 'platform', kind: 'provider_api_key', state: 'active' },
    MAJORITY_PRIMARY,
  );
}

/**
 * Retrieves active material for immediate provider execution only. Database or
 * KMS failures propagate so a future gateway dispatch fails closed.
 */
export async function getActiveCredentialMaterial(credentialId, { keyProvider, lease } = {}) {
  const id = requireId(credentialId, 'credentialId');
  const filter = lease === undefined ? { credential_id: id, state: 'active', quarantined: { $ne: true } } : liveLeaseFilter(lease);
  if (lease !== undefined && requireUuid(id, 'credentialId') !== filter.credential_id) return null;
  const record = await (await getDb()).collection(COLLECTION).findOne(filter, MAJORITY_PRIMARY);
  if (!record) return null;
  return decryptCredentialMaterial(record, keyProvider ?? getCredentialKeyProvider());
}

/**
 * Legacy-pool filter: records staged from api_keys, not removed or disabled.
 * It never matches by product scope, so it cannot widen gateway leases.
 * Legacy removal sets legacy_state.status = 'removed' (not the top-level state)
 * so it leaves the legacy pool without disabling the gateway credential.
 * Quarantined records stay in the pool so admins can still list them as leaked;
 * the gateway filters exclude them through the top-level quarantined flag.
 */
export const LEGACY_POOL_FILTER = {
  legacy_state: { $exists: true },
  'legacy_state.status': { $ne: 'removed' },
  state: { $in: ['staged', 'active'] },
};

/**
 * Decrypts a legacy-pool credential for one provider call. Failures propagate
 * so the legacy caller fails closed instead of using a stale or wrong key.
 */
export async function getLegacyCredentialMaterial(credentialId, { keyProvider } = {}) {
  const id = requireUuid(credentialId, 'credentialId');
  const record = await (await getDb()).collection(COLLECTION)
    .findOne({
      credential_id: id,
      ...LEGACY_POOL_FILTER,
      // Redis can briefly hold stale IDs after a failover. Never decrypt a
      // record the database says is disabled, removed or quarantined.
      // Cooldown stays usable here: it is a Redis-side concern.
      'legacy_state.status': { $nin: ['disabled', 'removed'] },
      quarantined: { $ne: true },
    }, MAJORITY_PRIMARY);
  if (!record) return null;
  return decryptCredentialMaterial(record, keyProvider ?? getCredentialKeyProvider());
}

/**
 * Claims one scoped credential on the shared Mongo primary. Server time and
 * an atomic update keep exclusivity independent of any worker's Redis node.
 */
export async function acquireGatewayCredential({ product, ttlMs, credentialId, excludeIds = [] }) {
  const scope = selectableScope(product);
  if (!Array.isArray(excludeIds) || excludeIds.length > 100 || excludeIds.some(value => !UUID.test(value))) {
    throw new TypeError('excludeIds must contain credential UUIDs');
  }
  if (!Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > 2_147_483_647) {
    throw new TypeError('ttlMs must be an integer between 1 and 2147483647');
  }
  const id = credentialId === undefined ? undefined : requireUuid(credentialId, 'credentialId');
  const leaseToken = randomUUID();
  const result = await (await getDb()).collection(COLLECTION).findOneAndUpdate(
    {
      ...scope,
      ...(id !== undefined && { credential_id: id }),
      ...(id === undefined && excludeIds.length > 0 && { credential_id: { $nin: excludeIds.map(value => value.toLowerCase()) } }),
      $expr: { $or: [
        { $eq: [{ $type: '$gateway_lease' }, 'missing'] },
        { $and: [
          { $eq: [{ $type: LEASE_EXPIRY }, 'date'] },
          { $lte: [LEASE_EXPIRY, '$$NOW'] },
        ] },
      ] },
    },
    [{ $set: { gateway_lease: {
      token: leaseToken,
      product,
      expires_at: { $dateAdd: { startDate: '$$NOW', unit: 'millisecond', amount: ttlMs } },
    } } }],
    {
      ...MAJORITY_WRITE,
      sort: { credential_id: 1 },
      projection: { _id: 0, credential_id: 1 },
      returnDocument: 'after',
      includeResultMetadata: true,
    },
  );
  if (result?.ok !== 1) throw new Error('Credential lease write was not acknowledged');
  if (!result.value) return null;
  return { credentialId: requireUuid(result.value.credential_id, 'credentialId'), leaseToken, product };
}

/**
 * Picks one active, non-quarantined credential scoped to the product that has no
 * live gateway lease. It only chooses an ID; the executor still takes the lease.
 * Returns null when none is free, so the route can answer 503.
 */
export async function selectGatewayCredentialId({ product, excludeIds = [] }) {
  if (!Array.isArray(excludeIds) || excludeIds.length > 100 || excludeIds.some(id => !UUID.test(id))) {
    throw new TypeError('excludeIds must contain credential UUIDs');
  }
  const rows = await (await getDb()).collection(COLLECTION).find({
    ...selectableScope(product),
    ...(excludeIds.length && { credential_id: { $nin: excludeIds.map(id => id.toLowerCase()) } }),
    $expr: { $or: [
      { $eq: [{ $type: '$gateway_lease' }, 'missing'] },
      { $and: [
        { $eq: [{ $type: LEASE_EXPIRY }, 'date'] },
        { $lte: [LEASE_EXPIRY, '$$NOW'] },
      ] },
    ] },
  }, { ...MAJORITY_PRIMARY, projection: { _id: 0, credential_id: 1 } }).limit(16).toArray();
  if (rows.length === 0) return null;
  return requireUuid(rows[Math.floor(Math.random() * rows.length)].credential_id, 'credentialId');
}

/**
 * Ids of every active, non-quarantined, non-cooling credential scoped to the product.
 * Used by the fast path to keep an in-process key ring, so no request reads this.
 */
export async function listSelectableGatewayCredentialIds(product) {
  const rows = await (await getDb()).collection(COLLECTION).find(
    selectableScope(product),
    { ...MAJORITY_PRIMARY, projection: { _id: 0, credential_id: 1 } },
  ).limit(200).toArray();
  return rows.map(row => requireUuid(row.credential_id, 'credentialId'));
}

/** Returns a conservative remaining lifetime using MongoDB's clock. */
export async function getGatewayCredentialLeaseRemainingMs(lease) {
  const filter = liveLeaseFilter(lease);
  const started = performance.now();
  const result = await (await getDb()).collection(COLLECTION).aggregate([
    { $match: filter },
    { $project: { _id: 0, remaining_ms: { $subtract: [LEASE_EXPIRY, '$$NOW'] } } },
  ], MAJORITY_PRIMARY).next();
  if (!result) return 0;
  if (!Number.isSafeInteger(result.remaining_ms) || result.remaining_ms <= 0) {
    throw new Error('Invalid credential lease lifetime');
  }
  return Math.max(0, result.remaining_ms - Math.ceil(performance.now() - started));
}

/** Clears only the matching lease, including after a credential is disabled. */
export async function releaseGatewayCredential(lease) {
  const filter = leaseIdentity(lease);
  const result = await (await getDb()).collection(COLLECTION).updateOne(
    filter,
    { $unset: { gateway_lease: '' } },
    MAJORITY_WRITE,
  );
  if (result?.acknowledged !== true) throw new Error('Credential lease release was not acknowledged');
  return result.modifiedCount === 1;
}

export async function disableCredential(credentialId, reason = 'operator') {
  const id = requireId(credentialId, 'credentialId');
  const result = await (await getDb()).collection(COLLECTION).updateOne(
    { credential_id: id, state: 'active' },
    { $set: { state: 'disabled', disabled_at: new Date(), disable_reason: reason, updated_at: new Date() } },
    MAJORITY_WRITE,
  );
  if (result?.acknowledged !== true) throw new Error('Credential disable was not acknowledged');
  return result.modifiedCount === 1;
}

const HARD_QUARANTINE_REASONS = /leaked|revoked/i;

export async function enableGatewayCredential(credentialId) {
  const id = requireUuid(credentialId, 'credentialId');
  const collection = (await getDb()).collection(COLLECTION);
  const record = await collection.findOne(
    { credential_id: id, owner: 'platform', kind: 'provider_api_key', 'scope.products': 'web' },
    { ...MAJORITY_PRIMARY, projection: { _id: 0, state: 1, quarantined: 1, quarantine_reason: 1 } },
  );
  if (!record) return { enabled: false, reason: 'not_found' };
  if (record.quarantined && HARD_QUARANTINE_REASONS.test(record.quarantine_reason ?? '')) {
    return { enabled: false, reason: 'quarantined' };
  }
  const result = await collection.updateOne(
    { credential_id: id, owner: 'platform', kind: 'provider_api_key', 'scope.products': 'web' },
    {
      $set: { state: 'active', quarantined: false, updated_at: new Date() },
      $unset: { quarantine_reason: '', quarantined_at: '', disabled_at: '', disable_reason: '', gateway_cooldown_until: '' },
    },
    MAJORITY_WRITE,
  );
  if (result?.acknowledged !== true) throw new Error('Gateway credential enable was not acknowledged');
  return { enabled: true };
}

export async function disableGatewayCredential(credentialId, reason = 'admin') {
  const id = requireUuid(credentialId, 'credentialId');
  const collection = (await getDb()).collection(COLLECTION);
  const result = await collection.updateOne(
    { credential_id: id, owner: 'platform', kind: 'provider_api_key', 'scope.products': 'web' },
    {
      $set: { state: 'disabled', disabled_at: new Date(), disable_reason: String(reason).slice(0, 64), updated_at: new Date() },
      $unset: { gateway_cooldown_until: '' },
    },
    MAJORITY_WRITE,
  );
  if (result?.acknowledged !== true) throw new Error('Gateway credential disable was not acknowledged');
  return { disabled: result.matchedCount === 1 };
}

export async function removeGatewayCredential(credentialId) {
  const id = requireUuid(credentialId, 'credentialId');
  const collection = (await getDb()).collection(COLLECTION);
  const record = await collection.findOne(
    { credential_id: id, owner: 'platform', kind: 'provider_api_key', 'scope.products': 'web' },
    { ...MAJORITY_PRIMARY, projection: { _id: 0, legacy_state: 1 } },
  );
  if (!record) return { removed: false };
  // Keep staged ciphertext if the key is still active in the legacy pool.
  if (record.legacy_state && record.legacy_state.status !== 'removed') {
    const result = await collection.updateOne(
      { credential_id: id },
      {
        $set: { state: 'staged', 'scope.products': [], updated_at: new Date() },
        $unset: { gateway_lease: '', gateway_cooldown_until: '', gateway_last_test: '' },
      },
      MAJORITY_WRITE,
    );
    if (result?.acknowledged !== true) throw new Error('Gateway credential demotion was not acknowledged');
    return { removed: result.matchedCount === 1 };
  }
  const result = await collection.deleteOne(
    { credential_id: id, owner: 'platform', kind: 'provider_api_key', 'scope.products': 'web' },
    MAJORITY_WRITE,
  );
  if (result?.acknowledged !== true) throw new Error('Gateway credential deletion was not acknowledged');
  return { removed: result.deletedCount === 1 };
}

export async function recordGatewayCredentialTest(credentialId, { ok, status, category, reason = null, model, latencyMs }) {
  const id = requireUuid(credentialId, 'credentialId');
  await (await getDb()).collection(COLLECTION).updateOne(
    { credential_id: id, owner: 'platform', kind: 'provider_api_key', 'scope.products': 'web' },
    {
      $set: {
        gateway_last_test: {
          ok: Boolean(ok),
          status,
          category,
          reason: reason ?? null,
          model,
          latency_ms: latencyMs ?? 0,
          tested_at: new Date(),
        },
      },
    },
    MAJORITY_WRITE,
  );
}

export async function clearGatewayCooldowns() {
  const result = await (await getDb()).collection(COLLECTION).updateMany(
    { owner: 'platform', kind: 'provider_api_key', 'scope.products': 'web', gateway_cooldown_until: { $exists: true } },
    { $unset: { gateway_cooldown_until: '' }, $set: { updated_at: new Date() } },
    MAJORITY_WRITE,
  );
  if (result?.acknowledged !== true) throw new Error('Gateway cooldown clear was not acknowledged');
  return { cleared: result.modifiedCount ?? 0 };
}

/**
 * Takes a key out of gateway rotation after the provider said the key itself is
 * bad (leaked, permission denied, invalid). Reversible by an operator. Never call
 * this for 5xx or network errors. The reason is a short enum label, never a body.
 */
export async function quarantineCredential(credentialId, reason, { operationId } = {}) {
  const id = requireUuid(credentialId, 'credentialId');
  const result = await (await getDb()).collection(COLLECTION).updateOne(
    { credential_id: id, owner: 'platform', kind: 'provider_api_key', quarantined: { $ne: true } },
    { $set: { quarantined: true, quarantine_reason: String(reason).slice(0, 64), quarantined_at: new Date(), updated_at: new Date(),
      ...(operationId && { gateway_health_quarantine_operation: requireUuid(operationId, 'operationId') }) } },
    { ...MAJORITY_WRITE, timeoutMS: 5000 },
  );
  if (result?.acknowledged !== true) throw new Error('Credential quarantine was not acknowledged');
  return result.modifiedCount === 1;
}

/** Ids of active, non-quarantined platform provider keys. Ids only, no material. */
export async function listActiveGatewayCredentialIds() {
  const rows = await (await getDb()).collection(COLLECTION).find(
    { owner: 'platform', kind: 'provider_api_key', state: 'active', quarantined: { $ne: true } },
    { ...MAJORITY_PRIMARY, projection: { _id: 0, credential_id: 1 } },
  ).toArray();
  return rows.map(row => row.credential_id);
}

/** Skips a key for a short time (default 60s) after a provider 429. */
export async function cooldownCredential(credentialId, ttlMs = 60_000, { operationId } = {}) {
  const id = requireUuid(credentialId, 'credentialId');
  if (!Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > 3_600_000) throw new TypeError('ttlMs must be 1 to 3600000');
  const result = await (await getDb()).collection(COLLECTION).updateOne(
    { credential_id: id, owner: 'platform', kind: 'provider_api_key' },
    [{ $set: { gateway_cooldown_until: { $dateAdd: { startDate: '$$NOW', unit: 'millisecond', amount: ttlMs } },
      ...(operationId && { gateway_health_cooldown_operation: requireUuid(operationId, 'operationId') }) } }],
    { ...MAJORITY_WRITE, timeoutMS: 5000 },
  );
  if (result?.acknowledged !== true) throw new Error('Credential cooldown was not acknowledged');
  return result.modifiedCount === 1;
}

/** Verify a specific missed health acknowledgement without retrieving key material. */
export async function confirmCredentialHealth(credentialId, operationId) {
  const credential_id = requireUuid(credentialId, 'credentialId');
  const operation = requireUuid(operationId, 'operationId');
  const row = await (await getDb()).collection(COLLECTION).findOne({
    credential_id, owner: 'platform', kind: 'provider_api_key',
  }, { ...MAJORITY_PRIMARY, timeoutMS: 2000, projection: { _id: 0, quarantined: 1, state: 1, gateway_health_quarantine_operation: 1, gateway_health_cooldown_operation: 1 } });
  return row == null || row.state === 'disabled' || row.quarantined === true || row.gateway_health_quarantine_operation === operation || row.gateway_health_cooldown_operation === operation;
}

/**
 * Counts of platform provider keys by health. Counts only: no ids, no material.
 * active = usable state and not quarantined; cooling and leased are subsets of active.
 */
export async function getGatewayKeyHealthCounts() {
  const base = { owner: 'platform', kind: 'provider_api_key' };
  const active = { ...base, state: 'active', quarantined: { $ne: true } };
  const leased = { $expr: { $and: [{ $eq: [{ $type: LEASE_EXPIRY }, 'date'] }, { $gt: [LEASE_EXPIRY, '$$NOW'] }] } };
  const cooling = { gateway_cooldown_until: { $gt: new Date() } };
  const collection = (await getDb()).collection(COLLECTION);
  const count = filter => collection.countDocuments(filter, MAJORITY_PRIMARY);
  const [total, activeCount, quarantined, coolingCount, leasedCount, free] = await Promise.all([
    count(base),
    count(active),
    count({ ...base, quarantined: true }),
    count({ ...active, ...cooling }),
    count({ ...active, ...leased }),
    count({ ...active, gateway_cooldown_until: { $not: { $gt: new Date() } },
      $expr: { $not: [leased.$expr] } }),
  ]);
  return { total, active: activeCount, quarantined, cooling: coolingCount, leased: leasedCount, free };
}

/**
 * Operator-only rotation of records encrypted under one retired wrapping key.
 * The cursor keeps memory bounded. A retry skips already rotated records.
 * Use a standalone DB connection for dry runs to avoid startup index writes.
 */
export async function rotateCredentialWrappingKeys(db, { fromKeyId, keyProvider, apply = false }) {
  const id = requireId(fromKeyId, 'fromKeyId');
  if (id === keyProvider.keyId || !keyProvider.getKeyProviderFor?.(id)) {
    throw new TypeError('Rotation requires a distinct historic wrapping key');
  }

  const collection = db.collection(COLLECTION);
  const filter = { 'material.kek_key_id': id };
  const summary = { checked: 0, rotated: 0, changedConcurrently: 0 };
  for await (const record of collection.find(filter)) {
    const wrapped = await rewrapCredentialDataKey(record, keyProvider);
    summary.checked++;
    if (!apply) continue;

    const result = await collection.updateOne(
      {
        _id: record._id,
        credential_id: record.credential_id,
        key_version: record.key_version,
        ...filter,
        'material.wrapped_dek': record.material.wrapped_dek,
      },
      {
        $set: {
          'material.kek_key_id': wrapped.kek_key_id,
          'material.wrapped_dek': wrapped.wrapped_dek,
          updated_at: new Date(),
        },
      },
      { writeConcern: { w: 'majority' } },
    );
    if (result.modifiedCount === 1) summary.rotated++;
    else summary.changedConcurrently++;
  }
  return { ...summary, remaining: await collection.countDocuments(filter) };
}

export async function ensureCredentialIndexes(db) {
  const collection = (db ?? await getDb()).collection(COLLECTION);
  await Promise.all([
    collection.createIndex({ credential_id: 1 }, { unique: true }),
    collection.createIndex({ state: 1, updated_at: 1 }),
    collection.createIndex({ 'metadata.fingerprint': 1 }, { unique: true }),
    collection.createIndex({ owner: 1, kind: 1, state: 1, 'scope.products': 1, credential_id: 1 }),
  ]);
}
