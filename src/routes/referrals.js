import { getUser, getReferrals, giftPremium, provisionReferralCode, getReferralOverviewCounts, parseReferralCursor } from '../db/users.js';
import { GiftEligibilityError } from '../db/giftEligibilityError.js';

const UNCONFIRMED_GIFT = Object.freeze({
  statusCode: 503, error: 'Service Unavailable', code: 'GIFT_OUTCOME_UNCONFIRMED',
  message: 'Could not confirm the gift. Check your gift balance and the recipient before trying again.',
});

export async function referralRoutes(fastify) {
  // Get current user's referral info
  fastify.get('/referrals/me', async (request) => {
    let user = await getUser(request.user.email);
    if (!user) {
      throw fastify.httpErrors.notFound('User not found');
    }

    // Ensure referral code exists for legacy users
    if (!user.referral_code) {
      user = await provisionReferralCode(user.email);
      if (!user) throw fastify.httpErrors.notFound('User not found');
    }

    const counts = await getReferralOverviewCounts(user.email);

    return {
      referral_code: user.referral_code,
      ...counts,
      gift_count: user.gift_count || 0,
    };
  });

  // Gift 1 month premium to another user (Premium users only)
  fastify.post('/referrals/gift', {
    schema: {
      body: {
        type: 'object',
        required: ['email'],
        properties: {
          email: { type: 'string', format: 'email' },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const confirmed = await giftPremium(request.user.email, request.body.email.toLowerCase());
      if (confirmed !== true) return reply.code(503).send(UNCONFIRMED_GIFT);
      return { message: `Successfully gifted 1 month of Premium to ${request.body.email}` };
    } catch (err) {
      if (err instanceof GiftEligibilityError) {
        return reply.code(400).send({ statusCode: 400, error: 'Bad Request', code: err.code, message: err.message });
      }
      return reply.code(503).send(UNCONFIRMED_GIFT);
    }
  });

  // List only one bounded page for the current referrer.
  fastify.get('/referrals/list', { schema: {
    querystring: { type: 'object', properties: {
      limit: { type: 'integer', minimum: 1, maximum: 100 },
      cursor: { type: 'string', maxLength: 49 },
    } },
  } }, async (request, reply) => {
    const { cursor, limit } = request.query;
    const after = cursor === undefined ? null : parseReferralCursor(cursor);
    if (cursor !== undefined && !after) return reply.code(400).send({ code: 'INVALID_CURSOR', error: 'Invalid referral cursor' });
    const { items, nextCursor } = await getReferrals(request.user.email, { limit, after });
    return {
      ...(nextCursor && { next_cursor: nextCursor }),
      referrals: items.map(r => {
        const parts = r.email.split('@');
        const name = parts[0] || '';
        const domain = parts[1] || '';
        const maskedName = name.length > 2 
          ? name.slice(0, 2) + '***' 
          : name.slice(0, 1) + '***';
        return {
          email_masked: `${maskedName}@${domain}`,
          created_at: r.created_at,
          plan: r.plan,
        };
      }),
    };
  });
}
