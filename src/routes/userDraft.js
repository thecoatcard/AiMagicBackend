import { requireAdmin } from '../auth/roles.js';
import { invalidateSession } from '../auth/session.js';
import { config } from '../config.js';
import { ASSIGNABLE_PLANS } from '../config/plans.js';
import { recordAuditLog } from '../db/auditLog.js';
import { checkAndRewardReferrer, commitUserDraft } from '../db/users.js';
import { invalidateDeveloperAccounts } from '../developer/invalidateAccounts.js';
import { invalidateUserLimitsCache } from '../middleware/rateLimiter.js';
import { getPlanDailyLimit } from '../redis/systemConfig.js';
import { notifyPlanChanged } from '../services/notifications.js';

const ROLES = ['user', 'admin'];
const LIMIT_FIELDS = ['max_requests_per_min', 'max_requests_per_day'];
const EXPIRY = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const limitSchema = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const baselineLimit = { ...limitSchema, type: ['integer', 'null'], minimum: 0 };

const bodySchema = {
  type: 'object', required: ['expected', 'changes'], additionalProperties: false,
  properties: {
    expected: {
      type: 'object', additionalProperties: false,
      required: ['plan', 'role', 'premium_expires_at', ...LIMIT_FIELDS],
      properties: {
        plan: { enum: [...ASSIGNABLE_PLANS, null] },
        role: { enum: [...ROLES, 'owner', null] },
        premium_expires_at: { type: ['string', 'null'], maxLength: 24 },
        max_requests_per_min: baselineLimit,
        max_requests_per_day: baselineLimit,
      },
    },
    changes: {
      type: 'object', minProperties: 1, additionalProperties: false,
      properties: {
        plan: { type: 'string', enum: ASSIGNABLE_PLANS },
        duration: { type: 'string', enum: ['1w', '1m'] },
        renew_premium: { const: true },
        role: { type: 'string', enum: ROLES },
        limits: {
          type: 'object', minProperties: 1, additionalProperties: false,
          properties: { max_requests_per_min: limitSchema, max_requests_per_day: limitSchema },
        },
      },
    },
  },
};

function parseExpectedExpiry(value) {
  if (value === null) return null;
  if (typeof value !== 'string' || !EXPIRY.test(value)) return undefined;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value ? date : undefined;
}

function sameAccount(a, b) {
  return typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
}

function invalid(reply, error) {
  return reply.code(400).send({ code: 'BAD_REQUEST', error });
}

export function registerUserDraftRoute(fastify) {
  fastify.patch('/v1/users/:email/draft', { preHandler: requireAdmin, schema: { body: bodySchema } }, async (request, reply) => {
    const { email } = request.params;
    const { expected, changes } = request.body;
    const actorEmail = request.user.email;
    if (changes.role !== undefined && (request.user.role !== 'owner'
      || sameAccount(email, actorEmail) || sameAccount(email, config.ownerEmail) || expected.role === 'owner')) {
      return reply.code(403).send({ code: 'FORBIDDEN', error: 'Role change is not allowed for this account' });
    }

    const previousExpiry = parseExpectedExpiry(expected.premium_expires_at);
    if (previousExpiry === undefined) return invalid(reply, 'Invalid original premium expiry');
    const renewal = changes.renew_premium === true;
    if (renewal && (expected.plan !== 'premium' || changes.plan !== 'premium')) {
      return invalid(reply, 'Premium renewal requires an existing Premium plan');
    }
    const planChanged = changes.plan !== undefined && (changes.plan !== expected.plan || renewal);
    if (changes.duration !== undefined && (!planChanged || changes.plan !== 'premium')) {
      return invalid(reply, 'Duration requires changing or explicitly renewing Premium');
    }
    const roleChanged = changes.role !== undefined && changes.role !== expected.role;
    const expectedFields = {};
    const set = {};
    const unset = {};
    const limitChanges = {};

    for (const field of LIMIT_FIELDS) {
      const value = changes.limits?.[field];
      if (value === undefined || value === expected[field]) continue;
      const key = 'limits.' + field;
      expectedFields[key] = expected[field];
      set[key] = value;
      limitChanges[field] = value;
    }
    const duration = planChanged && changes.plan === 'premium' ? (changes.duration ?? '1m') : null;
    let expiresAt = null;

    if (planChanged) {
      expectedFields.plan = expected.plan;
      expectedFields.premium_expires_at = previousExpiry;
      expectedFields['limits.max_requests_per_day'] = expected.max_requests_per_day;
      set.plan = changes.plan;
      if (duration) {
        expiresAt = new Date();
        expiresAt.setDate(expiresAt.getDate() + (duration === '1w' ? 7 : 30));
        set.premium_expires_at = expiresAt;
      } else {
        unset.premium_expires_at = '';
      }
      if (!Object.hasOwn(limitChanges, 'max_requests_per_day')) {
        unset['limits.max_requests_per_day'] = '';
        if (expected.max_requests_per_day !== null) limitChanges.max_requests_per_day = null;
      }
    }

    if (roleChanged) {
      expectedFields.role = expected.role;
      set.role = changes.role;
    }

    const limitsChanged = Object.keys(limitChanges).length > 0;
    const changed = [planChanged && 'plan', roleChanged && 'role', limitsChanged && 'limits'].filter(Boolean);
    if (changed.length === 0) return invalid(reply, 'No changes to save');

    let core;
    try {
      core = await commitUserDraft(email, expectedFields, set, unset);
    } catch {
      return reply.code(503).send({ code: 'DRAFT_SAVE_UNCONFIRMED', error: 'Could not confirm the save. Reload the account before retrying.' });
    }
    if (core.status === 'missing') return reply.code(404).send({ code: 'NOT_FOUND', error: 'User not found' });
    if (core.status === 'conflict') {
      return reply.code(409).send({ code: 'DRAFT_CONFLICT', error: 'The account changed since this draft opened. Reload and review the changes.' });
    }

    // The actual account record committed once. None of these cross-store effects can roll it back.
    const effects = [];
    const effect = (warning, run) => effects.push(Promise.resolve().then(run).then(() => null, () => {
      request.log.warn({ warning }, 'Post-commit account draft effect unconfirmed');
      return warning;
    }));
    const audit = (warning, action, meta) => effect(warning, () => recordAuditLog({ actorEmail, action, targetEmail: email, meta }));

    if (planChanged || roleChanged) {
      effect('DEVELOPER_CACHE_UNCONFIRMED', () => invalidateDeveloperAccounts([email], request.log, { confirm: true }));
    }
    if (planChanged || limitsChanged) effect('LIMITS_CACHE_UNCONFIRMED', () => invalidateUserLimitsCache(email));
    if (roleChanged) {
      effect('SESSION_INVALIDATION_UNCONFIRMED', () => invalidateSession(email));
      audit('ROLE_AUDIT_UNCONFIRMED', 'change_role', { role: changes.role });
    }
    if (limitsChanged) audit('LIMITS_AUDIT_UNCONFIRMED', 'change_limits', limitChanges);
    if (planChanged) {
      audit('PLAN_AUDIT_UNCONFIRMED', 'change_plan', {
        old_plan: expected.plan ?? 'free', new_plan: changes.plan, duration, ...(renewal && { renewed: true }),
      });
      if (changes.plan === 'premium' && core.referredBy) {
        effect('REFERRAL_REWARD_UNCONFIRMED', () => checkAndRewardReferrer(core.referredBy));
      }
      effect('PLAN_NOTIFICATION_UNCONFIRMED', async () => notifyPlanChanged(email, {
        oldPlan: expected.plan ?? 'free',
        newPlan: changes.plan,
        newLimit: limitChanges.max_requests_per_day ?? await getPlanDailyLimit(changes.plan),
        expiresAt,
      }, { confirmDispatch: true }));
    }

    return { updated: true, email, changed, warnings: (await Promise.all(effects)).filter(Boolean) };
  });
}
