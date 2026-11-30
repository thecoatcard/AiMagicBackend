import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'crypto';

const ALGORITHM = 'aes-256-gcm';
const DEK_BYTES = 32;
const IV_BYTES = 12;
const FINGERPRINT_PREFIX = 'sha256:';

function credentialError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function asBuffer(value, field) {
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (value instanceof Uint8Array) return Buffer.from(value);
  throw credentialError(`${field} must be binary data`, 'CREDENTIAL_KMS_INVALID_RESPONSE');
}

function assertKeyProvider(keyProvider) {
  if (!keyProvider || typeof keyProvider.wrapKey !== 'function' || typeof keyProvider.unwrapKey !== 'function') {
    throw credentialError('Credential key provider is unavailable', 'CREDENTIAL_KMS_UNAVAILABLE');
  }
  if (typeof keyProvider.keyId !== 'string' || !keyProvider.keyId) {
    throw credentialError('Credential key provider has no key ID', 'CREDENTIAL_KMS_INVALID_RESPONSE');
  }
}

function associatedData({ credentialId, keyVersion }) {
  return Buffer.from(`credential:${credentialId}:v${keyVersion}`, 'utf8');
}

export function credentialFingerprint(material) {
  return FINGERPRINT_PREFIX + createHash('sha256').update(material).digest('hex');
}

function publicMetadata(material) {
  const fingerprint = credentialFingerprint(material);
  return {
    fingerprint,
    // A display identifier only. It is not accepted as a credential selector
    // and contains no source material, even for a malformed short secret.
    display_hint: `credential:${fingerprint.slice(FINGERPRINT_PREFIX.length, FINGERPRINT_PREFIX.length + 12)}`,
  };
}

/**
 * Produces a portable encrypted credential record. The provider wraps a
 * per-record data-encryption key, so changing the KEK does not require
 * rewriting the whole credential store during an outage.
 *
 * The provider is injected. The backend supplies its host-backed keyring.
 * This module has no plaintext fallback.
 */
export async function createCredentialRecord({
  material,
  keyProvider,
  credentialId = randomUUID(),
  keyVersion = 1,
  owner = 'platform',
  scope = {},
  now = new Date(),
} = {}) {
  if (typeof material !== 'string' || !material.trim()) {
    throw credentialError('Credential material is required', 'CREDENTIAL_INVALID');
  }
  if (typeof credentialId !== 'string' || !credentialId || !Number.isSafeInteger(keyVersion) || keyVersion < 1) {
    throw credentialError('Credential identity is invalid', 'CREDENTIAL_INVALID');
  }
  assertKeyProvider(keyProvider);

  const dek = randomBytes(DEK_BYTES);
  try {
    const iv = randomBytes(IV_BYTES);
    const aad = associatedData({ credentialId, keyVersion });
    const cipher = createCipheriv(ALGORITHM, dek, iv);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(material, 'utf8'), cipher.final()]);
    const wrappedDek = asBuffer(await keyProvider.wrapKey(dek, { credentialId, keyVersion }), 'Wrapped data key');

    return {
      credential_id: credentialId,
      kind: 'provider_api_key',
      owner,
      scope,
      state: 'active',
      key_version: keyVersion,
      material: {
        algorithm: ALGORITHM,
        ciphertext: ciphertext.toString('base64'),
        iv: iv.toString('base64'),
        auth_tag: cipher.getAuthTag().toString('base64'),
        wrapped_dek: wrappedDek.toString('base64'),
        kek_key_id: keyProvider.keyId,
      },
      metadata: publicMetadata(material),
      created_at: now,
      updated_at: now,
    };
  } finally {
    dek.fill(0);
  }
}

async function unwrapCredentialDataKey(record, keyProvider) {
  if (typeof record?.credential_id !== 'string' || !record.credential_id ||
      !record.material || !Number.isSafeInteger(record.key_version) || record.key_version < 1) {
    throw credentialError('Credential record is invalid', 'CREDENTIAL_INVALID');
  }
  assertKeyProvider(keyProvider);
  const sealed = record.material;
  if (sealed.algorithm !== ALGORITHM) {
    throw credentialError('Credential encryption key is unavailable', 'CREDENTIAL_KMS_UNAVAILABLE');
  }

  const unwrappingProvider = sealed.kek_key_id === keyProvider.keyId
    ? keyProvider
    : keyProvider.getKeyProviderFor?.(sealed.kek_key_id);
  if (!unwrappingProvider) {
    throw credentialError('Credential encryption key is unavailable', 'CREDENTIAL_KMS_UNAVAILABLE');
  }

  const context = { credentialId: record.credential_id, keyVersion: record.key_version };
  let dek;
  try {
    dek = await unwrappingProvider.unwrapKey(Buffer.from(sealed.wrapped_dek, 'base64'), context);
    if (!(dek instanceof Uint8Array) || dek.length !== DEK_BYTES) {
      throw credentialError('Credential data key has an invalid length', 'CREDENTIAL_KMS_INVALID_RESPONSE');
    }
    return { dek, context };
  } catch (error) {
    if (dek instanceof Uint8Array) dek.fill(0);
    if (typeof error?.code === 'string' && error.code.startsWith('CREDENTIAL_')) throw error;
    throw credentialError('Credential material could not be decrypted', 'CREDENTIAL_DECRYPT_FAILED');
  }
}

/**
 * Decrypts material only for the immediate backend executor. Callers must not
 * persist, log, return, or place the returned value in Redis or a queue.
 */
export async function decryptCredentialMaterial(record, keyProvider) {
  const { dek, context } = await unwrapCredentialDataKey(record, keyProvider);
  const sealed = record.material;
  let plaintext;
  try {
    const iv = Buffer.from(sealed.iv, 'base64');
    if (iv.length !== IV_BYTES) throw credentialError('Credential IV is invalid', 'CREDENTIAL_INVALID');
    const decipher = createDecipheriv(ALGORITHM, dek, iv, { authTagLength: 16 });
    decipher.setAAD(associatedData(context));
    decipher.setAuthTag(Buffer.from(sealed.auth_tag, 'base64'));
    plaintext = decipher.update(Buffer.from(sealed.ciphertext, 'base64'));
    decipher.final();
    return plaintext.toString('utf8');
  } catch {
    throw credentialError('Credential material could not be decrypted', 'CREDENTIAL_DECRYPT_FAILED');
  } finally {
    plaintext?.fill(0);
    dek.fill(0);
  }
}

/** Rotates the wrapping key without decrypting the provider credential. */
export async function rewrapCredentialDataKey(record, keyProvider) {
  const { dek, context } = await unwrapCredentialDataKey(record, keyProvider);
  try {
    const wrappedDek = asBuffer(await keyProvider.wrapKey(dek, context), 'Wrapped data key');
    return { wrapped_dek: wrappedDek.toString('base64'), kek_key_id: keyProvider.keyId };
  } finally {
    dek.fill(0);
  }
}

/**
 * Test-only provider for exercising envelope behavior without a cloud KMS.
 * It must never be wired into process configuration or production bootstrap.
 */
export function createTestKeyProvider(key, keyId = 'test-kms-key') {
  const wrappingKey = asBuffer(key, 'Test wrapping key');
  if (wrappingKey.length !== DEK_BYTES) throw credentialError('Test wrapping key must be 32 bytes', 'CREDENTIAL_INVALID');

  return {
    keyId,
    async wrapKey(dataKey) {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv(ALGORITHM, wrappingKey, iv);
      const ciphertext = Buffer.concat([cipher.update(dataKey), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
    },
    async unwrapKey(wrapped) {
      const value = asBuffer(wrapped, 'Wrapped data key');
      if (value.length < IV_BYTES + 16 + DEK_BYTES) {
        throw credentialError('Wrapped data key is invalid', 'CREDENTIAL_KMS_INVALID_RESPONSE');
      }
      const decipher = createDecipheriv(ALGORITHM, wrappingKey, value.subarray(0, IV_BYTES));
      decipher.setAuthTag(value.subarray(IV_BYTES, IV_BYTES + 16));
      return Buffer.concat([decipher.update(value.subarray(IV_BYTES + 16)), decipher.final()]);
    },
  };
}
