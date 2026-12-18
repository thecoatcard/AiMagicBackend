import { requestShadowDecision } from './shadowDecisionTransport.js';
import { compareOpsShadow, evaluateOpsShadow } from './opsShadowPlaybook.js';

export function createOpsShadowReview({
  now = Date.now, request = requestShadowDecision,
} = {}) {
  let busy = false, nextAt = -Infinity;
  return async (snapshot, { compare = false } = {}) => {
    if (!compare || busy || now() < nextAt) return evaluateOpsShadow(snapshot, { now });
    return compareOpsShadow(snapshot, { now, decide: async payload => {
      if (busy || now() < nextAt) return null;
      busy = true;
      nextAt = now() + 60_000;
      try {
        const response = await request(payload);
        return response?.status === 200 ? response.data?.answers?.recommendation ?? null : null;
      } finally { busy = false; }
    } });
  };
}

export const reviewOpsShadow = createOpsShadowReview();
