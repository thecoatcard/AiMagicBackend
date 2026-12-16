// Attempt events are immutable. Retry-planned failures do not decide the request outcome.
const OUTCOMES = { succeeded: 'SUCCEEDED', failed: 'FAILED', cancelled: 'CANCELLED', unresolved: 'UNRESOLVED' };
const eq = (a, b) => ({ $eq: [a, b] });
const sum = field => ({ $sum: '$' + field });
function tokenSum(source, eligible) {
  const matches = eq('$usage.source', source);
  return { $sum: { $cond: [eligible ? { $and: [eligible, matches] } : matches, { $ifNull: ['$usage.total_tokens', 0] }, 0] } };
}

export function groupGatewayRequests({ attemptsSince } = {}) {
  const recentAttempt = attemptsSince && { $gte: ['$occurred_at', attemptsSince] };
  const terminal = status => ({ $max: { $cond: [
    { $and: [eq('$status', status), { $ne: [{ $ifNull: ['$retry_planned', false] }, true] }] }, 1, 0,
  ] } });
  return [
    { $group: {
      _id: '$request_id',
      product: { $first: '$product' },
      operation: { $first: '$operation' },
      account_email: { $first: '$account_email' },
      occurred_at: { $max: '$occurred_at' },
      attempts: { $sum: 1 },
      observed_tokens: tokenSum('observed'),
      estimated_tokens: tokenSum('estimated'),
      ...(recentAttempt && {
        today_attempts: { $sum: { $cond: [recentAttempt, 1, 0] } },
        today_observed_tokens: tokenSum('observed', recentAttempt),
        today_estimated_tokens: tokenSum('estimated', recentAttempt),
      }),
      succeeded: terminal(OUTCOMES.succeeded),
      failed: terminal(OUTCOMES.failed),
      cancelled: terminal(OUTCOMES.cancelled),
    } },
    { $set: { status: { $switch: {
      branches: Object.entries(OUTCOMES).filter(([name]) => name !== 'unresolved')
        .map(([name, status]) => ({ case: eq('$' + name, 1), then: status })),
      default: OUTCOMES.unresolved,
    } } } },
  ];
}

export const gatewayRequestTotals = () => ({
  requests: { $sum: 1 },
  attempts: sum('attempts'),
  ...Object.fromEntries(Object.entries(OUTCOMES).map(([field, status]) =>
    [field, { $sum: { $cond: [eq('$status', status), 1, 0] } }])),
});

export function gatewayTodayTotals(since) {
  const recentRequest = { $gte: ['$occurred_at', since] };
  return {
    requests_today: { $sum: { $cond: [recentRequest, 1, 0] } },
    today_attempts: sum('today_attempts'),
    today_observed_tokens: sum('today_observed_tokens'),
    today_estimated_tokens: sum('today_estimated_tokens'),
    ...Object.fromEntries(Object.entries(OUTCOMES).map(([field, status]) =>
      ['today_' + field, { $sum: { $cond: [{ $and: [recentRequest, eq('$status', status)] }, 1, 0] } }])),
  };
}

export const gatewayTokenTotals = () => ({
  observed_tokens: sum('observed_tokens'),
  estimated_tokens: sum('estimated_tokens'),
});
