import { getDb } from './client.js';
import { randomBytes } from 'crypto';
import { ObjectId } from 'mongodb';
import { invalidateDeveloperAccounts } from '../developer/invalidateAccounts.js';
import { GiftEligibilityError } from './giftEligibilityError.js';

/**
 * Generate a unique 8-character hex referral code.
 */
async function generateUniqueReferralCode(col) {
  let code;
  let exists = true;
  let attempts = 0;
  while (exists && attempts < 10) {
    code = randomBytes(4).toString('hex').toUpperCase();
    const existing = await col.findOne({ referral_code: code });
    if (!existing) {
      exists = false;
    }
    attempts++;
  }
  return code;
}


const DEFAULT_LIMITS = {
  max_requests_per_min: 60,
  // max_requests_per_day is intentionally omitted — it is now derived from user.plan.
  // Set it explicitly via PATCH /v1/users/:email/limits for per-user overrides.
};

// Read APIs must never expose reusable OTP material. Internal authentication
// paths continue to use getUser(), which deliberately returns these fields.
const PUBLIC_USER_PROJECTION = { _id: 0, previous_otp: 0, previous_otp_expires_at: 0, referral_count: 0, credential_epoch: 0 };
const EMAIL_CASE_INSENSITIVE = { locale: 'en', strength: 2 };

async function findUserForLogin(col, email, authoritative = false) {
  const normalizedEmail = email.trim().toLowerCase();
  // Resolve every capitalization variant to the same oldest matching account.
  // This also keeps legacy mixed-case records from splitting one identity.
  return col.findOne(
    { email: normalizedEmail },
    { collation: EMAIL_CASE_INSENSITIVE, sort: { _id: 1 }, ...(authoritative ? { readPreference: 'primary', readConcern: { level: 'majority' }, timeoutMS: 3000 } : {}) },
  );
}

export async function getUserForLogin(email, {authoritative = false} = {}) {
  return findUserForLogin((await getDb()).collection('users'), email, authoritative);
}

/**
 * Upsert a user document on login.
 * Creates with role:'user', status:'active', default limits if not already present.
 * Always updates last_login.
 * 
 * If a referralCode is provided and it's a new user, links them to the referrer.
 * 
 * Returns the persisted user document.
 */
export async function getOrCreateUser(email, referralCode = null, { includeAccountId = false, issuanceAccountId } = {}) {
  const db = await getDb();
  const col = db.collection('users');

  // 1. Check if user already exists
  let user = await findUserForLogin(col, email, issuanceAccountId !== undefined);
  // A bound OTP belongs only to the same preexisting identity, or to an
  // exclusively created new account if issuance observed no account.
  if (issuanceAccountId !== undefined && (issuanceAccountId === null ? user != null : user?._id == null || String(user._id) !== issuanceAccountId)) return null;
  // Preserve the stored identity used by existing entitlements and sessions.
  email = user?.email ?? email.toLowerCase();

  if (!user) {
    // 2. New User Creation Logic
    const newReferralCode = await generateUniqueReferralCode(col);
    let referredByEmail = null;

    if (referralCode) {
      const referrer = await col.findOne({ referral_code: referralCode.toUpperCase() });
      if (typeof referrer?.email === 'string' && referrer.email.toLowerCase() !== email) {
        referredByEmail = referrer.email;
      }
    }

    const insert = await col.updateOne({ email }, { $setOnInsert: {
      email,
      role:           'user',
      plan:           'free',
      status:         'active',
      limits:         { ...DEFAULT_LIMITS },
      usage:          { total_requests: 0 },
      created_at:     new Date(),
      last_login:     new Date(),
      referral_code:  newReferralCode,
      referred_by:    referredByEmail,
      gift_count:     0,
    } }, { upsert: true, writeConcern: { w: 'majority' } });

    if (issuanceAccountId === null && !insert?.upsertedId) return null;
    user = await col.findOne(issuanceAccountId === null ? { email, _id: insert.upsertedId } : { email }, includeAccountId ? {} : { projection: { _id: 0 } });
  } else {
    // The authentication path must retain the same persisted account if an
    // email is concurrently retired and reused. Never substitute another row.
    const filter = includeAccountId && user._id != null ? { _id: user._id, email } : { email };
    await col.updateOne(filter, { $set: { last_login: new Date() } });
    if (!user.referral_code) {
      const referralCode = await generateUniqueReferralCode(col);
      await col.updateOne({ ...filter, referral_code: null }, { $set: { referral_code: referralCode } });
    }
    user = await col.findOne(filter, includeAccountId ? {} : { projection: { _id: 0 } });
  }

  return user;
}


/**
 * Fetch a single user by email. Returns null only when the user is not found.
 * Storage errors propagate so authentication callers can fail closed without
 * confusing an outage with a deleted account.
 */
export async function getUser(email, { authOnly = false } = {}) {
  const db = await getDb();
  const users = db.collection('users');
  if (!authOnly) return users.findOne({ email }, { projection: { _id: 0 } });
  const [account] = await users.aggregate([
    { $match: { email: email.toLowerCase() } }, { $sort: { _id: 1 } }, { $limit: 1 },
    { $project: { _id: 1, email: 1, status: 1, role: 1, plan: 1, developer_api_access: 1, premium_expires_at: 1,
      credential_email: { $toLower: '$email' } } },
    { $lookup: { from: 'account_retirements', localField: 'credential_email', foreignField: '_id',
      pipeline: [{ $project: { _id: 1 } }, { $limit: 1 }], as: 'retirement' } },
    { $set: { has_retirement: { $gt: [{ $size: '$retirement' }, 0] } } },
    { $unset: ['credential_email', 'retirement'] },
  ], { collation: EMAIL_CASE_INSENSITIVE, readPreference: 'primary', readConcern: { level: 'majority' }, timeoutMS: 3000 }).toArray();
  return account ?? null;
}

/**
 * Populate a missing legacy referral code without recording a login or
 * creating a replacement account if this user disappears.
 */
export async function provisionReferralCode(email) {
  const col = (await getDb()).collection('users');
  const code = await generateUniqueReferralCode(col);
  const updated = await col.findOneAndUpdate(
    { email, referral_code: { $in: [null, ''] } },
    { $set: { referral_code: code } },
    { returnDocument: 'after', projection: { _id: 0 } },
  );
  // A parallel request may already have set a different code. Return only
  // what Mongo persisted, never the unused candidate.
  return updated ?? await col.findOne({ email }, { projection: { _id: 0 } });
}

export async function getPublicUser(email) {
  const db = await getDb();
  const users = db.collection('users');
  const user = await users.findOne({ email }, { projection: PUBLIC_USER_PROJECTION });
  if (!user) return null;
  const referral_count = await users.countDocuments({ referred_by: user.email }, { timeoutMS: 5000 });
  return { ...user, referral_count };
}

/**
 * List all users with optional pagination.
 */
export async function listUsers({ limit = 50, skip = 0 } = {}) {
  const db = await getDb();
  const col = db.collection('users');
  const [users, total] = await Promise.all([
    col.find({}, { projection: PUBLIC_USER_PROJECTION })
      .sort({ created_at: -1 })
      .skip(skip)
      .limit(limit)
      .toArray(),
    col.countDocuments({}),
  ]);
  return { users, total };
}

/**
 * Update a user's role. Returns false if user not found.
 */
export async function setUserRole(email, role) {
  const db = await getDb();
  const result = await db.collection('users').updateOne({ email }, { $set: { role } });
  if (result.modifiedCount) await invalidateDeveloperAccounts([email]);
  return result.matchedCount > 0;
}

/**
 * Update a user's status (active/blocked). Returns false if user not found.
 */
export async function setUserStatus(email, status) {
  const db = await getDb();
  const result = await db.collection('users').updateOne({ email }, { $set: { status } });
  if (result.modifiedCount) await invalidateDeveloperAccounts([email]);
  return result.matchedCount > 0;
}

/** Set the beta allowlist flag. Returns false if the user was not found. */
export async function setDeveloperApiAccess(email, enabled) {
  const db = await getDb();
  const result = await db.collection('users').updateOne({ email }, { $set: { developer_api_access: enabled } });
  return result.matchedCount > 0;
}

/**
 * Update per-user rate limits. Returns false if user not found.
 */
export async function setUserLimits(email, limits) {
  const db = await getDb();
  const set = {};
  if (limits.max_requests_per_min !== undefined) {
    set['limits.max_requests_per_min'] = limits.max_requests_per_min;
  }
  if (limits.max_requests_per_day !== undefined) {
    set['limits.max_requests_per_day'] = limits.max_requests_per_day;
  }
  if (Object.keys(set).length === 0) return false;
  const result = await db.collection('users').updateOne({ email }, { $set: set });
  return result.matchedCount > 0;
}

/**
 * Toggle the 'allow_previous_otp' setting for a user.
 */
export async function setAllowPreviousOtp(email, enabled) {
  const db = await getDb();
  const result = await db.collection('users').updateOne(
    { email },
    { $set: { allow_previous_otp: enabled } }
  );
  return result.matchedCount > 0;
}

/**
 * Update the stored previous OTP and its expiry.
 */
export async function updatePreviousOtp(email, otp, {accountId} = {}) {
  const db = await getDb();
  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + 3); // 3 days validity

  await db.collection('users').updateOne(
    accountId != null ? { email, _id:accountId } : { email },
    { 
      $set: { 
        previous_otp: otp,
        previous_otp_expires_at: expiresAt
      } 
    }
  );
}

export async function commitUserDraft(email, expectedFields, set, unset) {
  const db = await getDb();
  const col = db.collection('users');
  const target = await col.findOne({ email }, { projection: { _id: 1 } });
  if (!target) return { status: 'missing' };
  const update = {
    ...(Object.keys(set).length && { $set: set }),
    ...(Object.keys(unset).length && { $unset: unset }),
  };
  const previous = await col.findOneAndUpdate({ _id: target._id, email, ...expectedFields }, update, {
    returnDocument: 'before', upsert: false,
    projection: { _id: 1, referred_by: 1 },
  });
  return previous ? { status: 'saved', referredBy: previous.referred_by } : { status: 'conflict' };
}

/**
 * Update a user's plan (free / premium).
 * Also clears any custom max_requests_per_day override so the plan limit
 * takes effect immediately without needing a manual limits update.
 * Returns false if user not found.
 */
export async function setUserPlan(email, plan, expiresAt = null) {
  const db = await getDb();
  const col = db.collection('users');
  const update = {
    $set:   { plan },
    $unset: { 'limits.max_requests_per_day': '' },
  };

  if (plan === 'premium' && expiresAt) {
    update.$set.premium_expires_at = expiresAt;
  } else {
    update.$unset.premium_expires_at = '';
  }

  const result = await col.updateOne({ email }, update);
  if (result.modifiedCount) await invalidateDeveloperAccounts([email]);
  
  if (result.matchedCount > 0 && plan === 'premium') {
    // If this user just became premium, check if their referrer deserves a reward
    const user = await col.findOne({ email });
    if (user && user.referred_by) {
      await checkAndRewardReferrer(user.referred_by);
    }
  }

  return result.matchedCount > 0;
}

function countActivePremiumReferrals(col, email, now) {
  return col.countDocuments({
    referred_by: email,
    plan: 'premium',
    // Missing/null expiry is a perpetual premium grant.
    $or: [{ premium_expires_at: null }, { premium_expires_at: { $gt: now } }],
  });
}

/** Derive both counts in the same read from the account links, not from a mutable mirror. */
export async function getReferralOverviewCounts(email, now = new Date()) {
  const db = await getDb();
  const isPremium = {
    $and: [
      { $eq: ['$plan', 'premium'] },
      { $or: [
        { $eq: [{ $ifNull: ['$premium_expires_at', null] }, null] },
        { $and: [{ $eq: [{ $type: '$premium_expires_at' }, 'date'] }, { $gt: ['$premium_expires_at', now] }] },
      ] },
    ],
  };
  return await db.collection('users').aggregate([
    { $match: { referred_by: email } },
    { $group: { _id: null, referral_count: { $sum: 1 }, premium_referrals_count: { $sum: { $cond: [isPremium, 1, 0] } } } },
    { $project: { _id: 0 } },
  ], { timeoutMS: 5000 }).next() ?? { referral_count: 0, premium_referrals_count: 0 };
}

export async function getPremiumReferralCount(email, now = new Date()) {
  const db = await getDb();
  return countActivePremiumReferrals(db.collection('users'), email, now);
}

/**
 * Reward every unclaimed five-referral threshold already reached. A single
 * conditional document update records the thresholds and their rewards.
 */
export async function checkAndRewardReferrer(referrerEmail) {
  const db = await getDb();
  const col = db.collection('users');
  const now = new Date();
  const currentCount = await countActivePremiumReferrals(col, referrerEmail, now);
  const target = Math.floor(currentCount / 5) * 5;
  if (!Number.isSafeInteger(target) || target < 5) return;

  for (let attempt = 0; attempt < 8; attempt++) {
    const referrer = await col.findOne({ email: referrerEmail },
      { projection: { plan: 1, rewarded_milestones: 1 }, readPreference: 'primary', readConcern: { level: 'majority' }, timeoutMS: 5000 });
    if (!referrer) return;
    const previouslyAwarded = new Set(referrer.rewarded_milestones || []);
    const pending = [];
    for (let threshold = 5; threshold <= target; threshold += 5) {
      if (!previouslyAwarded.has(threshold)) pending.push(threshold);
    }
    if (!pending.length) return;

    const premium = referrer.plan === 'premium';
    const gifts = pending.length - (premium ? 0 : 1);
    const update = { $addToSet: { rewarded_milestones: { $each: pending } } };
    if (gifts) update.$inc = { gift_count: gifts };
    if (!premium) {
      update.$set = { plan: 'premium', premium_expires_at: new Date(now.getTime() + 30 * 86_400_000) };
      update.$unset = { 'limits.max_requests_per_day': '' };
    }
    // A simultaneous award or plan edit invalidates the entire write. Reading
    // back and recomputing all unclaimed thresholds avoids partial double credit.
    const award = await col.updateOne({
      email: referrerEmail,
      plan: referrer.plan ?? null,
      rewarded_milestones: { $nin: pending },
    }, update, { writeConcern: { w: 'majority' }, timeoutMS: 5000 });
    if (!award.acknowledged) throw new Error('Referral reward could not be confirmed');
    if (!award.modifiedCount) continue;
    if (!premium) await invalidateDeveloperAccounts([referrerEmail]);
    return;
  }
  throw new Error('Referral rewards changed repeatedly before they could be confirmed');
}

/**
 * Allow a premium user to gift 1 month of premium to another user if they have gifts.
 */
export async function giftPremium(giverEmail, receiverEmail) {
  const db = await getDb();
  if (typeof db.client?.withSession !== 'function') throw new Error('Premium gifting requires MongoDB transactions');
  const col = db.collection('users');
  const now = new Date();
  const giftDurationMs = 30 * 86_400_000;
  const transactionOptions = {
    readConcern: { level: 'snapshot' }, readPreference: 'primary',
    writeConcern: { w: 'majority' }, timeoutMS: 15_000,
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    let changed;
    try {
      changed = await db.client.withSession(session => session.withTransaction(async () => {
        const giver = await col.findOne({ email: giverEmail }, { session, projection: { plan: 1, gift_count: 1 } });
        if (!giver || giver.plan !== 'premium') {
          throw new GiftEligibilityError('PREMIUM_REQUIRED', 'Only premium users can gift premium');
        }

        if ((giver.gift_count || 0) <= 0) {
          throw new GiftEligibilityError('NO_GIFTS_AVAILABLE', 'You have no gifts available. Refer 5 premium users to earn a gift!');
        }

        const debit = await col.updateOne(
          { email: giverEmail, plan: 'premium', gift_count: { $gt: 0 } },
          { $inc: { gift_count: -1 } }, { session }
        );
        if (!debit.acknowledged) throw new Error('Gift debit was not acknowledged');
        if (debit.modifiedCount !== 1) throw new GiftEligibilityError('NO_GIFTS_AVAILABLE', 'You have no gifts available.');
        const credit = await col.updateOne({ email: receiverEmail }, [
          { $set: {
            plan: 'premium',
            // Expressions are evaluated against this update's atomic preimage.
            // Preserve indefinite premium and stack concurrent finite gifts.
            premium_expires_at: { $cond: [
              { $and: [{ $eq: ['$plan', 'premium'] }, { $eq: [{ $ifNull: ['$premium_expires_at', null] }, null] }] },
              { $ifNull: ['$premium_expires_at', '$$REMOVE'] },
              { $add: [
                { $cond: [
                  { $and: [{ $eq: ['$plan', 'premium'] }, { $eq: [{ $type: '$premium_expires_at' }, 'date'] }] },
                  { $max: ['$premium_expires_at', now] },
                  now,
                ] },
                giftDurationMs,
              ] },
            ] },
          } },
          { $unset: 'limits.max_requests_per_day' },
        ], { session });
        if (!credit.acknowledged) throw new Error('Gift credit was not acknowledged');
        if (credit.matchedCount === 1) return credit.modifiedCount === 1;
        const inserted = await col.insertOne({
          email: receiverEmail, plan: 'premium', premium_expires_at: new Date(now.getTime() + giftDurationMs),
          status: 'active', role: 'user', usage: { total_requests: 0 }, created_at: now, gift_count: 0,
        }, { session });
        if (!inserted.acknowledged || !inserted.insertedId) throw new Error('Gift recipient creation was not acknowledged');
        return true;
      }, transactionOptions));
    } catch (err) {
      // A concurrent recipient insert aborts the whole transaction. Re-read on a
      // fresh snapshot. An uncertain commit must never start a new transaction.
      if (err?.code === 11000 && !err.hasErrorLabel?.('UnknownTransactionCommitResult') && attempt === 0) continue;
      throw err;
    }
    if (typeof changed !== 'boolean') throw new Error('Gift commit result was not confirmed');
    if (changed) await invalidateDeveloperAccounts([receiverEmail]);
    return true;
  }
}


/**
 * Find all users whose premium plan has expired and revert them to 'free'.
 * This is meant to be called by a periodic background worker.
 */
export async function revertExpiredPremiums() {
  const users = (await getDb()).collection('users');
  const now = new Date();

  const expiredUsers = await users.find({
    plan:               'premium',
    premium_expires_at: { $lte: now },
  }, { projection: { _id: 0, email: 1 }, timeoutMS: 5_000 })
    .sort({ premium_expires_at: 1, email: 1 }).limit(100).toArray();

  if (expiredUsers.length === 0) return { reverted: 0 };

  const emails = [];
  for (const user of expiredUsers) {
    const result = await users.updateOne(
      { email: user.email, plan: 'premium', premium_expires_at: { $lte: now } },
      {
        $set: { plan: 'free' },
        $unset: { premium_expires_at: '', 'limits.max_requests_per_day': '' },
      },
      { timeoutMS: 5_000 },
    ).catch(() => null);
    if (!result || result.acknowledged === false) {
      // The interrupted write may have committed; do not label it a confirmed downgrade.
      // Keep earlier acknowledgments so their caller can invalidate sessions and audit them.
      await invalidateDeveloperAccounts([user.email]);
      return { reverted: emails.length, emails, partial: true };
    }
    if (result.modifiedCount) emails.push(user.email);
  }
  return { reverted: emails.length, emails };
}


/**
 * Delete a user document. Returns false if user not found.
 */
export async function deleteUser(email) {
  const db = await getDb();
  const scope = email.toLowerCase();
  const now = new Date();
  const removed = await db.client.withSession(session => session.withTransaction(async () => {
    const account = await db.collection('users').findOneAndDelete({ email: scope }, {
      session, projection: { _id: 1, email: 1 }, collation: EMAIL_CASE_INSENSITIVE, sort: { _id: 1 },
    });
    if (!account) return false;
    const retirement = await db.collection('account_retirements').updateOne({ _id: scope }, {
      $setOnInsert: { first_retired_at: now },
      $set: { last_retired_at: now, last_account_id: String(account._id) },
    }, { session, upsert: true });
    if (!retirement.acknowledged) throw new Error('Account retirement was not acknowledged');
    const credentials = { account_email: scope, revoked_at: null,
      $or: [{ account_id: String(account._id) }, { account_id: null }] };
    const revocation = { revoked_at: now, revocation_reason: 'account_retired' };
    const installations = await db.collection('installations').updateMany(credentials,
      { $set: { ...revocation, state: 'revoked', updated_at: now } }, { session });
    const refresh = await db.collection('refresh_tokens').updateMany(credentials, { $set: revocation }, { session });
    const developer = await db.collection('developer_api_keys').updateMany(credentials,
      { $set: revocation, $unset: { active_slot: '' } }, { session });
    if (![installations, refresh, developer].every(result => result.acknowledged)) throw new Error('Credential retirement was not acknowledged');
    return true;
  }, { readConcern: { level: 'snapshot' }, readPreference: 'primary', writeConcern: { w: 'majority' }, timeoutMS: 15_000 }));
  if (removed) await invalidateDeveloperAccounts([email, scope]);
  return removed === true;
}

/**
 * Fetch a user by their referral code.
 */
export async function getUserByReferralCode(code) {
  const db = await getDb();
  return db.collection('users').findOne({ referral_code: code.toUpperCase() }, { projection: { _id: 0 } });
}

/**
 * List all users referred by a specific email.
 */
const MAX_REFERRAL_PAGE = 100;
export function parseReferralCursor(cursor) {
  if (typeof cursor !== 'string' || cursor.length > 49) return null;
  const idText = cursor.slice(-24);
  if (!/^[a-f0-9]{24}$/.test(idText) || cursor.at(-25) !== '.') return null;
  const dateText = cursor.slice(0, -25);
  const _id = new ObjectId(idText);
  if (dateText === 'none') return { _id, created_at: null };
  const created_at = new Date(dateText);
  return Number.isFinite(created_at.getTime()) && created_at.toISOString() === dateText ? { _id, created_at } : null;
}

export async function getReferrals(email, { limit = MAX_REFERRAL_PAGE, after = null } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_REFERRAL_PAGE) throw new TypeError('Invalid referral page size');
  const db = await getDb();
  const filter = { referred_by: email };
  if (after?.created_at) {
    filter.$or = [
      { created_at: { $lt: after.created_at } },
      { created_at: after.created_at, _id: { $lt: after._id } },
      { created_at: null },
    ];
  } else if (after) {
    filter.created_at = null;
    filter._id = { $lt: after._id };
  }
  const rows = await db.collection('users')
    .find(filter, { projection: { email: 1, created_at: 1, plan: 1, _id: 1 }, timeoutMS: 5000 })
    .sort({ created_at: -1, _id: -1 })
    .limit(limit + 1)
    .toArray();
  const items = rows.slice(0, limit);
  const tail = items.at(-1);
  const nextCursor = rows.length > limit
    ? `${tail.created_at instanceof Date ? tail.created_at.toISOString() : 'none'}.${tail._id.toHexString()}` : null;
  return { items, nextCursor };
}


/**
 * Upsert the owner account.
 * - Always forces role:'owner' and status:'active' on the document.
 * - Creates the document with default limits/usage if it doesn't exist yet.
 * - Called on every startup so the owner role is self-healing if ever
 *   accidentally changed directly in the DB.
 */
export async function ensureOwner(email) {
  if (!email) return;
  const db = await getDb();
  const result = await db.collection('users').updateOne(
    { email },
    {
      $set: { role: 'owner', status: 'active' },
      $setOnInsert: {
        created_at: new Date(),
        limits: { ...DEFAULT_LIMITS },
        usage: { total_requests: 0 },
      },
    },
    { upsert: true }
  );
  if (result.modifiedCount || result.upsertedCount) await invalidateDeveloperAccounts([email]);
}

/**
 * List users with filtering, text search, and sorting.
 * @param {{ role?, plan?, status?, email?, limit?, skip?, sort? }} opts
 */
export async function listUsersFiltered({ role, plan, status, email, limit = 50, skip = 0, sort = 'created' } = {}) {
  const db = await getDb();
  const filter = {};
  if (role)   filter.role   = role;
  if (plan)   filter.plan   = plan;
  if (status) filter.status = status;
  if (email)  filter.email  = { $regex: email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };

  const sortMap = {
    email:   { email: 1 },
    usage:   { 'usage.total_requests': -1 },
    created: { created_at: -1 },
  };
  const sortObj = sortMap[sort] ?? { created_at: -1 };

  const col = db.collection('users');
  const [users, total] = await Promise.all([
    col.find(filter, { projection: PUBLIC_USER_PROJECTION })
      .sort(sortObj).skip(skip).limit(limit).toArray(),
    col.countDocuments(filter),
  ]);
  return { users, total };
}

/**
 * Aggregate user statistics broken down by role, plan, and status.
 */
export async function getUserStats() {
  const db = await getDb();
  const col = db.collection('users');
  const [total, byRole, byPlan, byStatus, totalReferrals, totalApiCalls] = await Promise.all([
    col.countDocuments(),
    col.aggregate([{ $group: { _id: '$role',   count: { $sum: 1 } } }]).toArray(),
    col.aggregate([{ $group: { _id: '$plan',   count: { $sum: 1 } } }]).toArray(),
    col.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]).toArray(),
    col.countDocuments({ referred_by: { $type: 'string', $ne: '' } }, { timeoutMS: 5000 }),
    col.aggregate([{ $group: { _id: null, count: { $sum: '$usage.total_requests' } } }]).next(),
  ]);
  return {
    total,
    by_role:        Object.fromEntries(byRole.map(r   => [r._id, r.count])),
    by_plan:        Object.fromEntries(byPlan.map(r   => [r._id, r.count])),
    by_status:      Object.fromEntries(byStatus.map(r => [r._id, r.count])),
    total_referrals: totalReferrals,
    total_api_calls: totalApiCalls?.count  || 0,
  };
}

/**
 * Bulk update a set of users.
 * @param {string[]} emails
 * @param {object}   update          - fields to $set (e.g. { status: 'blocked' })
 * @param {object|null} [unset=null] - fields to $unset (e.g. { 'limits.max_requests_per_day': '' })
 * @returns {{ matched: number, modified: number }}
 */
export async function bulkUpdateUsers(emails, update, unset = null) {
  const db = await getDb();
  const op = {};
  if (update && Object.keys(update).length > 0) op.$set = update;
  if (unset && Object.keys(unset).length > 0)   op.$unset = unset;
  const result = await db.collection('users').updateMany(
    { email: { $in: emails } },
    op
  ).catch(async error => {
    // A failed multi-document write can still have changed some candidates.
    await invalidateDeveloperAccounts(emails);
    throw error;
  });
  // Mongo gives a total modified count, so evict every candidate after a change.
  if (result.modifiedCount) await invalidateDeveloperAccounts(emails);
  return { matched: result.matchedCount, modified: result.modifiedCount };
}

/**
 * Ensure indexes exist on the users collection.
 * Includes exact uniqueness and a case-insensitive lookup index on email.
 */
export async function ensurePremiumExpiryIndex() {
  const db = await getDb();
  return db.collection('users').createIndex({ plan: 1, premium_expires_at: 1, email: 1 }, { maxTimeMS: 5_000 });
}

export async function ensureUserIndexes() {
  const db = await getDb();
  const col = db.collection('users');
  
  // Standard unique index
  await col.createIndex({ email: 1 }, { unique: true });

  // Case-insensitive index for fast Admin searches
  // Collation strength 2 = ignore case
  await col.createIndex(
    { email: 1 },
    { 
      name: 'email_case_insensitive',
      collation: EMAIL_CASE_INSENSITIVE
    }
  );

  // Referral code index
  await col.createIndex({ referral_code: 1 }, { unique: true, sparse: true });
  await col.createIndex({ referred_by: 1 });
}
