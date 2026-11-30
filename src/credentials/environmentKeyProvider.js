import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';

const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

function kmsError(code, message = 'Credential KMS is unavailable') {
  const error = new Error(message);
  error.code = code;
  return error;
}

function parseKey(value, field) {
  if (typeof value !== 'string' || !value) throw kmsError('CREDENTIAL_KMS_UNAVAILABLE');
  const key = Buffer.from(value, 'base64');
  if (key.length !== KEY_BYTES || key.toString('base64') !== value) {
    key.fill(0);
    throw kmsError('CREDENTIAL_KMS_INVALID_RESPONSE', `${field} must be a canonical base64-encoded 256-bit key`);
  }
  return key;
}

function requireKeyId(value, field) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(value)) {
    throw kmsError('CREDENTIAL_KMS_INVALID_RESPONSE', `${field} is invalid`);
  }
  return value;
}

function associatedData({ credentialId, keyVersion }) {
  return Buffer.from(`credential:${credentialId}:v${keyVersion}`, 'utf8');
}

/**
 * No-cost envelope-key provider backed by a 256-bit host environment secret.
 * It has no process-global cache and never exposes the secret through records,
 * errors, or logs. The envelope clears unwrapped data keys after use.
 */
export function createEnvironmentKeyProvider({ keyId, base64Key }) {
  const id = requireKeyId(keyId, 'CREDENTIAL_KMS_ACTIVE_KEY_ID');
  const wrappingKey = parseKey(base64Key, 'CREDENTIAL_KMS_ACTIVE_KEY_BASE64');

  return {
    keyId: id,
    async wrapKey(dataKey, context) {
      if (!(dataKey instanceof Uint8Array) || dataKey.length !== KEY_BYTES) {
        throw kmsError('CREDENTIAL_KMS_INVALID_RESPONSE', 'Credential data key is invalid');
      }
      try {
        const iv = randomBytes(IV_BYTES);
        const cipher = createCipheriv(ALGORITHM, wrappingKey, iv);
        cipher.setAAD(associatedData(context));
        const ciphertext = Buffer.concat([cipher.update(dataKey), cipher.final()]);
        return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
      } catch {
        throw kmsError('CREDENTIAL_KMS_UNAVAILABLE');
      }
    },
    async unwrapKey(wrappedKey, context) {
      if (!Buffer.isBuffer(wrappedKey) || wrappedKey.length !== IV_BYTES + TAG_BYTES + KEY_BYTES) {
        throw kmsError('CREDENTIAL_KMS_INVALID_RESPONSE', 'Wrapped credential data key is invalid');
      }
      let dataKey;
      try {
        const decipher = createDecipheriv(ALGORITHM, wrappingKey, wrappedKey.subarray(0, IV_BYTES));
        decipher.setAAD(associatedData(context));
        decipher.setAuthTag(wrappedKey.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
        dataKey = decipher.update(wrappedKey.subarray(IV_BYTES + TAG_BYTES));
        decipher.final();
        return dataKey;
      } catch {
        dataKey?.fill(0);
        throw kmsError('CREDENTIAL_DECRYPT_FAILED', 'Credential material could not be decrypted');
      }
    },
  };
}

/**
 * Builds an active encryption key plus optional historic decrypt-only keys.
 * `previousKeysJson` must be a JSON object mapping key IDs to base64 256-bit
 * keys. Remove a historic key only after every record has been rewrapped.
 */
export function createEnvironmentKeyRing({ activeKeyId, activeBase64Key, previousKeysJson = '{}' }) {
  let previousKeys;
  try {
    previousKeys = JSON.parse(previousKeysJson);
  } catch {
    throw kmsError('CREDENTIAL_KMS_INVALID_RESPONSE', 'CREDENTIAL_KMS_PREVIOUS_KEYS_JSON must be a JSON object');
  }
  if (previousKeys === null || Array.isArray(previousKeys) || typeof previousKeys !== 'object') {
    throw kmsError('CREDENTIAL_KMS_INVALID_RESPONSE', 'CREDENTIAL_KMS_PREVIOUS_KEYS_JSON must be a JSON object');
  }

  const active = createEnvironmentKeyProvider({ keyId: activeKeyId, base64Key: activeBase64Key });
  const providers = new Map([[active.keyId, active]]);
  for (const [keyId, base64Key] of Object.entries(previousKeys)) {
    if (keyId === active.keyId) {
      throw kmsError('CREDENTIAL_KMS_INVALID_RESPONSE', 'Historic key IDs must not include the active key ID');
    }
    const { unwrapKey } = createEnvironmentKeyProvider({ keyId, base64Key });
    providers.set(keyId, Object.freeze({ unwrapKey }));
  }
  return {
    ...active,
    getKeyProviderFor(keyId) {
      return providers.get(keyId) ?? null;
    },
  };
}
