import { randomUUID } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { createOtpValue, persistOtp, verifyOtp } from '../../src/auth/otp.js';

const TEST_EMAIL = /^[a-z0-9]+@example\.test$/;
const ID_PROJECTION = { projection: { _id: 1, email: 1, status: 1 } };

// Test fixture only. It has no routes, no email delivery, and no native or
// legacy authentication callers. The opaque challenge never comes from HTTP.
export function createReviewOtpBridge({ enabled, database, binding } = {}) {
  if (enabled !== true) return null;
  const challenges = new WeakMap();
  async function lookup(filter) {
    const row = await (await database()).collection('users').findOne(filter, ID_PROJECTION);
    return row?._id instanceof ObjectId && row.email === filter.email && row.status === 'active' &&
      (!filter._id || row._id.equals(filter._id)) ? row : null;
  }

  return Object.freeze({
    async issueSyntheticChallenge(email) {
      if (typeof email !== 'string' || !TEST_EMAIL.test(email)) return null;
      const account = await lookup({ email, status:'active' });
      if (!account) return null;
      const scope = 'private-web-review:' + randomUUID();
      const otp = createOtpValue();
      const accountId = new ObjectId(account._id.toHexString());
      // A unique per-challenge scope prevents resend and challenge generation
      // races from associating a code with a different account generation.
      await persistOtp(email, otp, scope);
      const challenge = Object.freeze({});
      challenges.set(challenge, { accountId, email, scope });
      return { challenge, otp }; // Synthetic delivery only; never log this value.
    },

    async verifySyntheticChallenge(challenge, otp) {
      const metadata = challenges.get(challenge);
      if (!metadata || typeof otp !== 'string' || !/^\d{6}$/.test(otp)) return null;
      const { accountId, email, scope } = metadata;
      try {
        if (!await lookup({ _id:accountId, email, status:'active' })) {
          challenges.delete(challenge);
          return null;
        }
        const verified = await verifyOtp(email, otp, scope);
        if (!verified.valid || challenges.get(challenge) !== metadata) return null;
        // Redis Lua consumed the code first. A failed Mongo reread returns no
        // permit; the recovery is fresh sign-in, never reuse or email backfill.
        challenges.delete(challenge);
        return await binding.captureFreshSignIn({ accountId, email, method:'fresh-otp' });
      } catch (error) {
        // A transport failure may have consumed the OTP. Do not retry or
        // restore a challenge when either storage outcome is uncertain.
        challenges.delete(challenge);
        throw error;
      }
    },
  });
}
