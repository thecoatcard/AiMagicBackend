import { describe, expect, it } from 'vitest';
import { createCredentialRecord, createTestKeyProvider, decryptCredentialMaterial } from '../../src/credentials/envelope.js';

const material = 'AIza-sensitive-provider-material';
const provider = () => createTestKeyProvider(Buffer.alloc(32, 7));

describe('credential envelope', () => {
  it('stores no plaintext material and decrypts only through its matching provider', async () => {
    const record = await createCredentialRecord({
      material,
      keyProvider: provider(),
      credentialId: 'credential-123',
      keyVersion: 2,
      owner: 'platform',
      scope: { products: ['web'] },
      now: new Date('2026-11-30T00:00:00.000Z'),
    });

    expect(record).toMatchObject({
      credential_id: 'credential-123',
      state: 'active',
      key_version: 2,
      material: { algorithm: 'aes-256-gcm', kek_key_id: 'test-kms-key' },
    });
    expect(JSON.stringify(record)).not.toContain(material);
    expect(record.metadata.fingerprint).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(record.metadata.display_hint).toMatch(/^credential:[a-f0-9]{12}$/);
    await expect(decryptCredentialMaterial(record, provider())).resolves.toBe(material);
  });

  it('binds encrypted material to its credential identity and key version', async () => {
    const record = await createCredentialRecord({ material, keyProvider: provider(), credentialId: 'credential-a' });
    await expect(decryptCredentialMaterial({ ...record, credential_id: 'credential-b' }, provider()))
      .rejects.toMatchObject({ code: 'CREDENTIAL_DECRYPT_FAILED' });
    await expect(decryptCredentialMaterial({ ...record, key_version: 2 }, provider()))
      .rejects.toMatchObject({ code: 'CREDENTIAL_DECRYPT_FAILED' });
  });

  it('fails closed for a missing or mismatched KMS provider', async () => {
    await expect(createCredentialRecord({ material, keyProvider: null }))
      .rejects.toMatchObject({ code: 'CREDENTIAL_KMS_UNAVAILABLE' });

    const record = await createCredentialRecord({ material, keyProvider: provider() });
    await expect(decryptCredentialMaterial(record, createTestKeyProvider(Buffer.alloc(32, 8), 'other-key')))
      .rejects.toMatchObject({ code: 'CREDENTIAL_KMS_UNAVAILABLE' });
  });

  it('does not leak malformed short material through display metadata', async () => {
    const record = await createCredentialRecord({ material: 'abc', keyProvider: provider() });
    // Random UUID and ciphertext can coincidentally contain the three letters.
    // Verify the exact public display metadata rather than searching unrelated fields.
    expect(record.metadata).toEqual({
      fingerprint: 'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      display_hint: 'credential:ba7816bf8f01',
    });
  });

  it('rejects a truncated authentication tag', async () => {
    const record = await createCredentialRecord({ material, keyProvider: provider() });
    record.material.auth_tag = Buffer.from(record.material.auth_tag, 'base64').subarray(0, 12).toString('base64');

    await expect(decryptCredentialMaterial(record, provider()))
      .rejects.toMatchObject({ code: 'CREDENTIAL_DECRYPT_FAILED' });
  });
});
