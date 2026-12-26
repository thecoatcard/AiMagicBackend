
import { createHash, createPublicKey, verify } from 'node:crypto';
import { isIP } from 'node:net';
import { types } from 'node:util';
import { createIndependentReviewAuthority } from './composioReviewEnrollment.js';
import { COMPOSIO_PROJECT_METADATA, lookupComposioProviderBinding } from '../routes/composioProviderRegistry.js';

const brands = new WeakSet();
const HASH = /^[a-f0-9]{64}$/;
const SHA = /^[a-f0-9]{40}$/;
const ID = /^[A-Za-z0-9_-]{1,160}$/;
const DESCRIPTOR = ['v', 'realm', 'projectId', 'reviewOrigin', 'rpId', 'authorityIssuer', 'authorityAudience',
  'authorityKeySha256', 'providerKeySha256', 'releaseSha', 'holderDirectoryDigest', 'ingressPolicyDigest',
  'issuedAtMs', 'expiresAtMs', 'toolkits'];
const PIN = ['toolkit', 'authConfigId', 'policyDigest', 'profile'];
const PROFILE = ['tool', 'version', 'inputSchemaSha256', 'outputSchemaSha256'];
const ownData = (value, keys) => {
  if (!value || typeof value !== 'object' || types.isProxy(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  return Reflect.ownKeys(descriptors).length === keys.length &&
    keys.every(key => Object.hasOwn(descriptors, key) && Object.hasOwn(descriptors[key], 'value'));
};
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const fingerprint = key => createHash('sha256').update(key.export({ format: 'der', type: 'spki' })).digest('hex');
const jsonHooksAbsent = () => !Object.hasOwn(Object.prototype, 'toJSON') && !Object.hasOwn(Array.prototype, 'toJSON');
const current = (d, now) => Number.isSafeInteger(now) && Number.isSafeInteger(d.issuedAtMs) &&
  Number.isSafeInteger(d.expiresAtMs) && d.issuedAtMs <= now && now < d.expiresAtMs &&
  d.expiresAtMs - d.issuedAtMs <= 86_400_000;

function publicOrigin(value) {
  try {
    if (typeof value !== 'string') return null;
    const u = new URL(value);
    const host = u.hostname;
    if (u.origin !== value || u.protocol !== 'https:' || u.port || u.username || u.password ||
        isIP(host.replace(/^\[|\]$/g, '')) || !host.includes('.') || host.endsWith('.') ||
        /(^|\.)(localhost|invalid|test|example|local|internal|onion)$|(^|\.)example\.(com|net|org)$/.test(host)) return null;
    return u;
  } catch { return null; }
}

function pinsFrom(toolkits) {
  if (!Array.isArray(toolkits) || types.isProxy(toolkits) || Object.getPrototypeOf(toolkits) !== Array.prototype ||
      !toolkits.length || toolkits.length > 15 || Reflect.ownKeys(toolkits).length !== toolkits.length + 1) return null;
  const pins = [];
  for (let i = 0; i < toolkits.length; i++) {
    const property = Object.getOwnPropertyDescriptor(toolkits, String(i));
    if (!property || !Object.hasOwn(property, 'value') || !ownData(property.value, PIN)) return null;
    const p = property.value;
    const binding = lookupComposioProviderBinding(p.toolkit);
    if (!binding || binding.scheme !== 'managed_oauth2' || p.authConfigId !== binding.authConfigId ||
        !matches(HASH, p.policyDigest) || pins.some(pin => pin.toolkit === p.toolkit)) return null;
    if (p.profile !== null && (!ownData(p.profile, PROFILE) ||
        !matches(/^[A-Z][A-Z0-9_]{1,127}$/, p.profile.tool) ||
        !p.profile.tool.startsWith(p.toolkit.toUpperCase() + '_') ||
        /FIXTURE|SYNTHETIC/.test(p.profile.tool) ||
        !matches(/^[A-Za-z0-9._:\-]{1,80}$/, p.profile.version) || /^(latest|fixture|synthetic)/i.test(p.profile.version) ||
        !matches(HASH, p.profile.inputSchemaSha256) || !matches(HASH, p.profile.outputSchemaSha256))) return null;
    pins.push(Object.freeze({ ...p, profile: p.profile === null ? null : Object.freeze({ ...p.profile }) }));
  }
  return Object.freeze(pins);
}

export function productionDescriptorBytes(d) {
  // The versioned ordered tuple is the signing contract; the signer must not
  // sign a parsed descriptor with omitted/extra properties or a fixture realm.
  return Buffer.from('aimagic-project-verifier/production-v1/descriptor\0' +
    JSON.stringify([...DESCRIPTOR.slice(0, -1).map(k => d[k]), d.toolkits.map(pin =>
      [pin.toolkit, pin.authConfigId, pin.policyDigest, pin.profile === null ? null : PROFILE.map(k => pin.profile[k])])]), 'utf8');
}

function publicKey(pem, algorithm) {
  if (typeof pem !== 'string' || pem.length > 8192 || !pem.startsWith('-----BEGIN PUBLIC KEY-----')) throw Error('Invalid public key');
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== algorithm || algorithm === 'ec' && key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw Error('Wrong key algorithm');
  return key;
}

// This is a bootstrap proof verifier, not a provider connection or approval
// grant. The operator independently provisions the public keys and authentic
// signed descriptor. A test key cannot manufacture authority in a deployment
// with different pinned keys. Evidence digests bind the audited deployment
// artifacts; their contents must separately be verified by the operator.
export function verifyProductionProjectBootstrap({ descriptor: d, signature, rootPublicKeyPem, authorityPublicKeyPem,
  providerPublicKeyPem, expectedRootSha256, expectedReleaseSha, expectedAuthorityIssuer, now = Date.now } = {}) {
  try {
    if (!jsonHooksAbsent() || !ownData(d, DESCRIPTOR) || d.v !== 1 || d.realm !== 'production' ||
        d.projectId !== COMPOSIO_PROJECT_METADATA.projectId ||
        d.reviewOrigin !== new URL(COMPOSIO_PROJECT_METADATA.targetCallbackUrl).origin ||
        !matches(SHA, d.releaseSha) || d.releaseSha !== expectedReleaseSha ||
        !matches(HASH, d.authorityKeySha256) || !matches(HASH, d.providerKeySha256) ||
        !matches(HASH, d.holderDirectoryDigest) || !matches(HASH, d.ingressPolicyDigest) ||
        d.holderDirectoryDigest === d.ingressPolicyDigest ||
        !matches(ID, d.authorityAudience) || !current(d, now())) return null;
    const origin = publicOrigin(d.reviewOrigin), issuer = publicOrigin(d.authorityIssuer);
    if (!origin || !issuer || d.rpId !== origin.hostname || origin.hostname === issuer.hostname ||
        d.authorityIssuer !== expectedAuthorityIssuer || !matches(HASH, expectedRootSha256)) return null;
    const pins = pinsFrom(d.toolkits);
    if (!pins) return null;
    const root = publicKey(rootPublicKeyPem, 'ed25519');
    const provider = publicKey(providerPublicKeyPem, 'ed25519');
    const authorityKey = publicKey(authorityPublicKeyPem, 'ec');
    if (fingerprint(root) !== expectedRootSha256 || fingerprint(provider) !== d.providerKeySha256 ||
        fingerprint(authorityKey) !== d.authorityKeySha256 || new Set([fingerprint(root), fingerprint(provider), fingerprint(authorityKey)]).size !== 3) return null;
    const bytes = typeof signature === 'string' && /^[A-Za-z0-9_-]{86}$/.test(signature) && Buffer.from(signature, 'base64url');
    if (!bytes || bytes.toString('base64url') !== signature || !verify(null, productionDescriptorBytes({ ...d, toolkits: pins }), root, bytes)) return null;
    const descriptor = Object.freeze({ ...d, toolkits: pins });
    const authority = createIndependentReviewAuthority({ issuer: d.authorityIssuer, audience: d.authorityAudience, publicKeyPem: authorityPublicKeyPem });
    const proof = Object.freeze({ descriptor, authority, isCurrent: () => jsonHooksAbsent() && current(descriptor, now()) });
    brands.add(proof);
    return proof;
  } catch { return null; }
}

export const isProductionProjectBootstrap = value => brands.has(value) && value.isCurrent() === true;

/** Deployment secret-store inputs only; no request/user override. */
export function readProductionProjectBootstrap(env = process.env) {
  try {
    if (env.COMPOSIO_PROJECT_VERIFIER_ENABLED !== 'true' || env.EXTERNAL_REVIEW_SETUP_ENABLED !== 'true' ||
        env.COMPOSIO_PROJECT_VERIFIER_PROJECT_ID !== COMPOSIO_PROJECT_METADATA.projectId ||
        env.COMPOSIO_PROJECT_VERIFIER_ORIGIN !== new URL(COMPOSIO_PROJECT_METADATA.targetCallbackUrl).origin ||
        !matches(SHA, env.RENDER_GIT_COMMIT) || env.COMPOSIO_PROJECT_VERIFIER_RELEASE_SHA !== env.RENDER_GIT_COMMIT ||
        typeof env.COMPOSIO_PROJECT_VERIFIER_DESCRIPTOR !== 'string' || env.COMPOSIO_PROJECT_VERIFIER_DESCRIPTOR.length > 32_768) return null;
    const descriptor = JSON.parse(env.COMPOSIO_PROJECT_VERIFIER_DESCRIPTOR);
    // Require the exact canonical JSON supplied by the signer, including no
    // duplicate keys, ambiguous encoding or extra whitespace.
    if (JSON.stringify(descriptor) !== env.COMPOSIO_PROJECT_VERIFIER_DESCRIPTOR) return null;
    return verifyProductionProjectBootstrap({
      descriptor,
      signature: env.COMPOSIO_PROJECT_VERIFIER_SIGNATURE,
      rootPublicKeyPem: env.COMPOSIO_PROJECT_VERIFIER_ROOT_PUBLIC_KEY,
      authorityPublicKeyPem: env.COMPOSIO_PROJECT_VERIFIER_AUTHORITY_PUBLIC_KEY,
      providerPublicKeyPem: env.COMPOSIO_PROJECT_VERIFIER_PROVIDER_PUBLIC_KEY,
      expectedRootSha256: env.COMPOSIO_PROJECT_VERIFIER_ROOT_SHA256,
      expectedReleaseSha: env.RENDER_GIT_COMMIT,
      expectedAuthorityIssuer: env.COMPOSIO_PROJECT_VERIFIER_AUTHORITY_ISSUER,
    });
  } catch { return null; }
}
