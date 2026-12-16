import { getDb } from './client.js';
import { randomBytes } from 'crypto';
import { invalidateDeveloperAccounts } from '../developer/invalidateAccounts.js';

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
const PUBLIC_USER_PROJECTION = { _id: 0, previous_otp: 0, previous_otp_expires_at: 0 };
const EMAIL_CASE_INSENSITIVE = { locale: 'en', strength: 2 };

async function findUserForLogin(col, email) {
  const normalizedEmail = email.trim().toLowerCase();
  // Resolve every capitalization variant to the same oldest matching account.
  // This also keeps legacy mixed-case records from splitting one identity.
  return col.findOne(
    { email: normalizedEmail },
    { collation: EMAIL_CASE_INSENSITIVE, sort: { _id: 1 } },
  );
}

export async function getUserForLogin(email) {
  return findUserForLogin((await getDb()).collection('users'), email);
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
export async function getOrCreateUser(email, referralCode = null) {
  const db = await getDb();
  const col = db.collection('users');

  // 1. Check if user already exists
  let user = await findUserForLogin(col, email);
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

    const creation = await col.updateOne({ email }, { $setOnInsert: {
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
      referral_count: 0,
      gift_count:     0,
    } }, { upsert: true });
    if (creation.upsertedCount && referredByEmail) {
      await col.updateOne({ email: referredByEmail }, { $inc: { referral_count: 1 } });
    }

    user = await col.findOne({ email }, { projection: { _id: 0 } });
  } else {
    await col.updateOne({ email }, { $set: { last_login: new Date() } });
    if (!user.referral_code) {
      const referralCode = await generateUniqueReferralCode(col);
      await col.updateOne({ email, referral_code: null }, { $set: { referral_code: referralCode } });
    }
    user = await col.findOne({ email }, { projection: { _id: 0 } });
  }

  return user;
}


/**
 * Fetch a single user by email. Returns null only when the user is not found.
 * Storage errors propagate so authentication callers can fail closed without
 * confusing an outage with a deleted account.
 */
export async function getUser(email) {
  const db = await getDb();
  return db.collection('users').findOne({ email }, { projection: { _id: 0 } });
}

export async function getPublicUser(email) {
  const db = await getDb();
  return db.collection('users').findOne({ email }, { projection: PUBLIC_USER_PROJECTION });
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
export async function updatePreviousOtp(email, otp) {
  const db = await getDb();
  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + 3); // 3 days validity

  await db.collection('users').updateOne(
    { email },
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

/**
 * Check if a referrer has 5 or more successful premium referrals.
 * If they hit exactly 5, 10, 15... (multiples of 5), reward them with 1 month of premium.
 */
export async function checkAndRewardReferrer(referrerEmail) {
  const db = await getDb();
  const col = db.collection('users');
  
  // Count referrals who are currently premium
  const premiumReferralsCount = await col.countDocuments({
    referred_by: referrerEmail,
    plan: 'premium'
  });

  if (premiumReferralsCount > 0 && premiumReferralsCount % 5 === 0) {
    const milestone = premiumReferralsCount;
    const referrer = await col.findOne({ email: referrerEmail });
    
    // Ensure this milestone hasn't been rewarded yet
    if (!referrer) return;
    const milestones = referrer.rewarded_milestones || [];
    if (milestones.includes(milestone)) return;

    if (referrer.plan === 'premium') {
      // REWARD for Premium: Increment Gift Count
      const award = await col.updateOne(
        { email: referrerEmail, rewarded_milestones: { $ne: milestone }, plan: referrer.plan },
        { 
          $inc: { gift_count: 1 },
          $push: { rewarded_milestones: milestone }
        }
      );
      if (award.modifiedCount) console.info(`[Referrals] Rewarded Premium user ${referrerEmail} with 1 Gift for reaching ${premiumReferralsCount} premium referrals.`);
    } else {
      // REWARD for Free: 1 month of premium for self
      const now = new Date();
      const newExpiry = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

      const award = await col.updateOne(
        { email: referrerEmail, rewarded_milestones: { $ne: milestone }, plan: referrer.plan },
        { 
          $set: { 
            plan: 'premium',
            premium_expires_at: newExpiry
          },
          $push: { rewarded_milestones: milestone },
          $unset: { 'limits.max_requests_per_day': '' }
        }
      );
      if (award.modifiedCount) {
        await invalidateDeveloperAccounts([referrerEmail]);
        console.info(`[Referrals] Rewarded Free user ${referrerEmail} with 1 month premium for reaching ${premiumReferralsCount} premium referrals.`);
      }
    }
  }
}

/**
 * Allow a premium user to gift 1 month of premium to another user if they have gifts.
 */
export async function giftPremium(giverEmail, receiverEmail) {
  const db = await getDb();
  const col = db.collection('users');

  const giver = await col.findOne({ email: giverEmail });
  if (!giver || giver.plan !== 'premium') {
    throw new Error('Only premium users can gift premium');
  }

  if ((giver.gift_count || 0) <= 0) {
    throw new Error('You have no gifts available. Refer 5 premium users to earn a gift!');
  }

  const now = new Date();
  const oneMonthLater = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

  // Consume gift and update receiver
  const debit = await col.updateOne(
    { email: giverEmail, plan: 'premium', gift_count: { $gt: 0 } },
    { $inc: { gift_count: -1 } }
  );
  if (!debit.modifiedCount) throw new Error('You have no gifts available.');

  let result;
  try {
    result = await col.updateOne(
      { email: receiverEmail },
      {
        $set: {
          plan: 'premium',
          premium_expires_at: oneMonthLater
        },
        $unset: { 'limits.max_requests_per_day': '' },
        $setOnInsert: {
          status: 'active',
          role: 'user',
          usage: { total_requests: 0 },
          created_at: now,
          referral_count: 0,
          gift_count: 0
        }
      },
      { upsert: true }
    );

  } catch (err) {
    // Rollback giver's gift count if receiver update fails
    await col.updateOne(
      { email: giverEmail },
      { $inc: { gift_count: 1 } }
    ).catch(() => {});
    throw err;
  }
  if (result.modifiedCount || result.upsertedCount) await invalidateDeveloperAccounts([receiverEmail]);
  return result.matchedCount > 0 || result.upsertedCount > 0;
}


/**
 * Find all users whose premium plan has expired and revert them to 'free'.
 * This is meant to be called by a periodic background worker.
 */
export async function revertExpiredPremiums() {
  const db = await getDb();
  const now = new Date();

  // 1. Find the target users
  const expiredUsers = await db.collection('users').find({
    plan:               'premium',
    premium_expires_at: { $lte: now },
  }).toArray();

  if (expiredUsers.length === 0) return { reverted: 0 };

  const emails = [];
  for (const user of expiredUsers) {
    const result = await db.collection('users').updateOne(
      { email: user.email, plan: 'premium', premium_expires_at: { $lte: now } },
      {
        $set: { plan: 'free' },
        $unset: { premium_expires_at: '', 'limits.max_requests_per_day': '' },
      }
    ).catch(async error => {
      // Earlier writes committed, and Mongo may have applied the interrupted write too.
      await invalidateDeveloperAccounts([...emails, user.email]);
      throw error;
    });
    if (result.modifiedCount) emails.push(user.email);
  }
  return { reverted: emails.length, emails };
}


/**
 * Atomically increment total_requests usage counter.
 * Fire-and-forget — caller should not await.
 */
export function incrementUserUsage(email, count = 1) {
  getDb()
    .then(db =>
      db.collection('users').updateOne(
        { email },
        { $inc: { 'usage.total_requests': count } }
      )
    )
    .catch(() => {}); // never block the request path
}

/**
 * Atomically decrement total_requests usage counter.
 * Fire-and-forget — caller should not await.
 */
export function decrementUserUsage(email, count = 1) {
  getDb()
    .then(db =>
      db.collection('users').updateOne(
        { email },
        { $inc: { 'usage.total_requests': -count } }
      )
    )
    .catch(() => {});
}

/**
 * Delete a user document. Returns false if user not found.
 */
export async function deleteUser(email) {
  const db = await getDb();
  const result = await db.collection('users').deleteOne({ email });
  if (result.deletedCount) await invalidateDeveloperAccounts([email]);
  return result.deletedCount > 0;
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
export async function getReferrals(email) {
  const db = await getDb();
  return db.collection('users')
    .find({ referred_by: email }, { projection: { email: 1, created_at: 1, plan: 1, _id: 0 } })
    .sort({ created_at: -1 })
    .toArray();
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
    col.aggregate([{ $group: { _id: null, count: { $sum: '$referral_count' } } }]).next(),
    col.aggregate([{ $group: { _id: null, count: { $sum: '$usage.total_requests' } } }]).next(),
  ]);
  return {
    total,
    by_role:        Object.fromEntries(byRole.map(r   => [r._id, r.count])),
    by_plan:        Object.fromEntries(byPlan.map(r   => [r._id, r.count])),
    by_status:      Object.fromEntries(byStatus.map(r => [r._id, r.count])),
    total_referrals: totalReferrals?.count || 0,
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
