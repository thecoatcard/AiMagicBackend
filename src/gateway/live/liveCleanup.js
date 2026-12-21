// Cleans the final transcript of a Live session inside the gateway, so the client does not send the text
// back in a second HTTP request. It runs the same text generation as POST /v1/ai/generate (same profile,
// quota, key rotation and usage records), just from the session instead of a request.
import { createHash } from 'node:crypto';
import { authorizeGatewayCapability, GATEWAY_CAPABILITY_PROFILES } from '../capabilityPolicy.js';
import { getSharedAccountQuota } from '../sharedAccountQuota.js';
import { executeFastRequest } from '../fast/executeFastRequest.js';
import { executeGatewayRequest } from '../executeGatewayRequest.js';
import { parseGenerateInput } from '../requestContract.js';
import { config } from '../../config.js';

// Live operation -> the text operation that cleans its transcripts. Only the products that dictate.
const CLEANUP_OPERATION = { flow_live: 'flow_cleanup', dictation_live: 'dictation_cleanup' };
const MODEL = 'text_fast';
// Same wrapper the client puts around a transcript, so the model sees exactly what the HTTP call would send.
const TRANSCRIPT_OPEN = '<transcript>';
const TRANSCRIPT_CLOSE = '</transcript>';

export function createLiveCleanup({ prepare, profiles = GATEWAY_CAPABILITY_PROFILES } = {}) {
  if (typeof prepare !== 'function') return null;
  return {
    supports: handle => Object.hasOwn(CLEANUP_OPERATION, handle.operation) &&
      Boolean(profiles[handle.product]?.[CLEANUP_OPERATION[handle.operation]]),
    maxSystemBytes: handle => profiles[handle.product]?.[CLEANUP_OPERATION[handle.operation]]?.context?.maxSystemBytes,

    /** Returns { text, usage } or null when it could not be produced (the client then cleans it itself). */
    async run({ handle, system, transcript, signal }) {
      const operation = CLEANUP_OPERATION[handle.operation];
      if (!operation || signal?.aborted) return null;
      const text = `${TRANSCRIPT_OPEN}\n${transcript.split(TRANSCRIPT_CLOSE).join('')}\n${TRANSCRIPT_CLOSE}`;
      const parsed = parseGenerateInput({ text, systemInstruction: system, temperature: 0 }, { providerContext: handle.product === 'flow' });
      if (!parsed) return null;
      const user = { email: handle.accountEmail, installationId: handle.installationId, product: handle.product };
      const input = { operation, model: MODEL, input: parsed, tools: [] };
      const policy = authorizeGatewayCapability({ ...input, product: user.product }, profiles);
      if (!policy.allowed || policy.profile.kind !== 'generate') return null;
      const fastPathEnabled = Boolean(config.fastPathFor?.(user.email));
      const [sharedAccountQuota, prepared] = await Promise.all([
        getSharedAccountQuota(),
        prepare({ user, profile: policy.profile, input, signal, fastPathEnabled }),
      ]);
      if (!prepared || signal?.aborted) return null;
      const execute = fastPathEnabled ? executeFastRequest : executeGatewayRequest;
      const result = await execute({
        ...prepared,
        ...(sharedAccountQuota && { reservation: { ...prepared.reservation, sharedAccountQuota } }),
        signal,
        request: {
          accountEmail: user.email, installationId: user.installationId, product: user.product, operation,
          idempotencyKey: createHash('sha256').update(JSON.stringify([handle.sessionId, MODEL, parsed])).digest('hex').slice(0, 36),
          payload: { model: MODEL, input: { ...parsed }, tools: [] },
        },
      });
      return result.status === 'succeeded' && typeof result.value === 'string'
        ? { text: result.value, usage: result.usage ?? null } : null;
    },
  };
}
