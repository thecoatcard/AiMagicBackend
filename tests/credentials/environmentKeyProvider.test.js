import { describe, expect, it } from 'vitest';
import { createCredentialRecord, decryptCredentialMaterial } from '../../src/credentials/envelope.js';
import { createEnvironmentKeyProvider, createEnvironmentKeyRing } from '../../src/credentials/environmentKeyProvider.js';

const keyOne = Buffer.alloc(32, 1).toString('base64');
const keyTwo = Buffer.alloc(32, 2).toString('base64');

describe('self-managed environment credential keyring', () => {
  it('encrypts and decrypts with authenticated credential context', async () => {
    const provider = createEnvironmentKeyProvider({ keyId: 'local-v1', base64Key: keyOne });
    const record = await createCredentialRecord({ material: 'secret', keyProvider: provider, credentialId: 'credential-1', keyVersion: 1 });
    await expect(decryptCredentialMaterial(record, provider)).resolves.toBe('secret');
    await expect(decryptCredentialMaterial({ ...record, credential_id: 'other' }, provider))
      .rejects.toMatchObject({ code: 'CREDENTIAL_DECRYPT_FAILED' });
  });

  it('supports decrypt-only historic keys during a rotation', async () => {
    const oldProvider = createEnvironmentKeyProvider({ keyId: 'local-v1', base64Key: keyOne });
    const oldRecord = await createCredentialRecord({ material: 'secret', keyProvider: oldProvider, credentialId: 'credential-1' });
    const rotatingRing = createEnvironmentKeyRing({
      activeKeyId: 'local-v2',
      activeBase64Key: keyTwo,
      previousKeysJson: JSON.stringify({ 'local-v1': keyOne }),
    });

    await expect(decryptCredentialMaterial(oldRecord, rotatingRing)).resolves.toBe('secret');
    expect(rotatingRing.getKeyProviderFor('local-v1')).not.toHaveProperty('wrapKey');
    const currentRecord = await createCredentialRecord({ material: 'next', keyProvider: rotatingRing, credentialId: 'credential-2' });
    expect(currentRecord.material.kek_key_id).toBe('local-v2');
  });

  it('rejects malformed or absent deployment secrets', () => {
    expect(() => createEnvironmentKeyProvider({ keyId: 'local-v1', base64Key: 'not-a-key' }))
      .toThrow('canonical base64-encoded 256-bit key');
    expect(() => createEnvironmentKeyRing({ activeKeyId: 'local-v1', activeBase64Key: keyOne, previousKeysJson: '[]' }))
      .toThrow('JSON object');
    expect(() => createEnvironmentKeyRing({
      activeKeyId: 'local-v1', activeBase64Key: keyOne, previousKeysJson: JSON.stringify({ 'local-v1': keyOne }),
    })).toThrow('must not include the active key ID');
  });
});
