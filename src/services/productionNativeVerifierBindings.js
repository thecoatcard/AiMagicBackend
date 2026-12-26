
import { validateInstallationAccessToken } from '../auth/v2Session.js';
import { getActiveInstallation } from '../db/installations.js';
import { getUser } from '../db/users.js';
import { getDb } from '../db/client.js';
import { isMaintenanceMode } from '../redis/systemConfig.js';
import { composio } from '../routes/composio.js';
import { validConnectionPrincipal } from '../routes/composioConnectionAttempts.js';
import { assertPrivateSession, resolveVerifiedConnection } from '../routes/composioConnectionProof.js';
import { isProductionProjectBootstrap } from './productionProjectBootstrap.js';

const READ = Object.freeze({ readPreference: 'primary', readConcern: { level: 'majority' }, timeoutMS: 5000 });
const ID = /^[A-Za-z0-9_-]{1,160}$/;
const HASH = /^[a-f0-9]{64}$/;
const validPrincipal = p => validConnectionPrincipal(p) && p.product === 'flow';
const samePrincipal = (a, b) => validPrincipal(a) && validPrincipal(b) &&
  ['owner', 'accountId', 'installationId', 'sessionEpoch', 'product'].every(k => a[k] === b[k]);

// Server-side only and guarded by a verified deployment descriptor. Provides
// actual independent native identity and private-session readback, but never
// creates a new provider session, authorizes a hosted link, or grants review.
// Those operations require the separately implemented production capability.
export function createProductionNativeVerifierBindings({
  bootstrap,
  validateIdentity = token => validateInstallationAccessToken(token, { requireVerifiedIdentity: true }),
  lookupInstallation = id => getActiveInstallation(id, { authoritative: true }),
  lookupUser = email => getUser(email, { authOnly: true }),
  dbLookup = getDb,
  sdkLookup = composio,
  maintenance = isMaintenanceMode,
} = {}) {
  if (!isProductionProjectBootstrap(bootstrap)) return null;
  const guard = async () => isProductionProjectBootstrap(bootstrap) && await maintenance() === false &&
    isProductionProjectBootstrap(bootstrap);

  async function reauthorizeInstallation(principal) {
    if (!validPrincipal(principal)) return null;
    try {
      if (!await guard()) return null;
      // No browser-supplied account aliases or raw app email as authority. The
      // installation itself and then the current account must agree with the
      // exact immutable principal; retired/reused emails cannot change it.
      const installation = await lookupInstallation(principal.installationId);
      if (!installation || installation.installation_id !== principal.installationId ||
          installation.account_id !== principal.accountId || installation.product !== 'flow' ||
          installation.state !== 'active' || installation.revoked_at !== null ||
          typeof installation.account_email !== 'string' || !installation.account_email) return null;
      const user = await lookupUser(installation.account_email);
      if (!user || String(user._id) !== principal.accountId || user.status !== 'active' ||
          user.has_retirement === true || typeof user.email !== 'string' ||
          user.email.toLowerCase() !== installation.account_email.toLowerCase()) return null;
      if (!await guard()) return null;
      const finalInstallation = await lookupInstallation(principal.installationId);
      if (!finalInstallation || finalInstallation.installation_id !== installation.installation_id ||
          finalInstallation.account_id !== installation.account_id || finalInstallation.account_email !== installation.account_email ||
          finalInstallation.product !== 'flow' || finalInstallation.state !== 'active' || finalInstallation.revoked_at !== null ||
          !await guard()) return null;
      return Object.freeze({ owner: principal.owner, accountId: principal.accountId, installationId: principal.installationId,
        sessionEpoch: principal.installationId, product: 'flow' });
    } catch { return null; }
  }

  async function authorizeNative(request) {
    const auth = request?.headers?.authorization;
    if (typeof auth !== 'string' || !/^Bearer [^\s]+$/.test(auth) || request.headers.cookie ||
        Object.keys(request.query ?? {}).length || request.user?.impersonated || request.user?.supportSession ||
        request.user?.sessionClient === 'admin-mobile') return null;
    try {
      if (!await guard()) return null;
      const identity = await validateIdentity(auth.slice(7));
      if (identity?.valid !== true || typeof identity.accountId !== 'string' ||
          identity.accountId !== identity.verifiedAccountId || identity.product !== 'flow') return null;
      if (request.user && (request.user.accountId !== identity.accountId ||
          request.user.installationId !== identity.installationId || request.user.product !== identity.product)) return null;
      return reauthorizeInstallation({ owner: 'aimagic_' + identity.accountId, accountId: identity.accountId,
        installationId: identity.installationId, sessionEpoch: identity.installationId, product: 'flow' });
    } catch { return null; }
  }

  async function resolveNativeSession(principal, toolkit) {
    const pin = bootstrap.descriptor.toolkits.find(entry => entry.toolkit === toolkit);
    if (!pin || !samePrincipal(principal, await reauthorizeInstallation(principal))) return null;
    try {
      const db = await dbLookup(), sdk = sdkLookup();
      const sessions = db?.collection('composio_sessions');
      if (!sessions || typeof sdk?.use !== 'function') return null;
      const saved = await sessions.findOne({ _id: principal.owner }, READ);
      if (!saved || saved._id !== principal.owner || saved.setupClaim || typeof saved.sessionId !== 'string' || !ID.test(saved.sessionId)) return null;
      const signal = AbortSignal.timeout(10_000);
      const session = await sdk.use(saved.sessionId, undefined, { signal, maxRetries: 0 });
      assertPrivateSession(session, principal.owner, saved.sessionId);
      if (session.config?.auth_configs?.[toolkit] !== pin.authConfigId) return null;
      const proof = await resolveVerifiedConnection({ sdk, session, owner: principal.owner, toolkit, signal });
      if (signal.aborted || proof.status !== 'disconnected' || proof.accountId ||
          proof.owner !== principal.owner || proof.toolkit !== toolkit || proof.sessionId !== saved.sessionId ||
          !HASH.test(proof.sessionPolicyFingerprint ?? '')) return null;
      const final = await sessions.findOne({ _id: principal.owner }, READ);
      if (!final || final._id !== principal.owner || final.sessionId !== saved.sessionId || final.setupClaim ||
          !samePrincipal(principal, await reauthorizeInstallation(principal)) || signal.aborted) return null;
      return Object.freeze({ sessionId: saved.sessionId, sessionPolicyFingerprint: proof.sessionPolicyFingerprint });
    } catch { return null; }
  }

  return Object.freeze({ authorizeNative, reauthorizeInstallation, resolveNativeSession });
}
