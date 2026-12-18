import { describe, expect, it, vi } from 'vitest';
import {
  authorizeGatewayCapability,
  GATEWAY_CAPABILITY_PROFILES,
} from '../../../src/gateway/capabilityPolicy.js';
import { LIVE_CAPABILITY_PROFILES, mergeLiveProfiles } from '../../../src/gateway/liveProfiles.js';
import { createGatewayLiveWiring } from '../../../src/gateway/gatewayLiveWiring.js';

const credentialId = 'dcb3fcb8-6dfa-4b5e-abe0-2c9b358dba9b';

describe('live profiles and gatewayLiveWiring', () => {
  it('keeps the admitted provider model across a later routing change', async () => {
    const getAssignedModel = vi.fn().mockResolvedValue('chosen-transcribe-live');
    const createUpstreamImpl = vi.fn();
    const wiring = createGatewayLiveWiring({ getAssignedModel, createUpstreamImpl, selectCredential: async () => credentialId });
    const user = { product: 'dictation' };
    const input = { operation: 'dictation_live', model: 'live_stt' };
    const profile = wiring.profiles.dictation.dictation_live;
    const prepared = await wiring.prepareLive({ user, profile, input });
    getAssignedModel.mockResolvedValue('new-transcribe-live');
    wiring.createUpstream({ handle: { ...user, ...input, ...prepared } });
    expect(getAssignedModel).toHaveBeenCalledExactlyOnceWith('dictation', 'dictation_live');
    expect(createUpstreamImpl).toHaveBeenCalledWith(expect.objectContaining({ providerModel: 'chosen-transcribe-live' }));
  });
  it('merges HTTP and Live profiles without collisions and authorizes all three native live products', () => {
    const merged = mergeLiveProfiles(GATEWAY_CAPABILITY_PROFILES, LIVE_CAPABILITY_PROFILES);
    expect(authorizeGatewayCapability({ product: 'flow', operation: 'flow_live', model: 'live_stt', tools: [] }, merged).allowed).toBe(true);
    expect(authorizeGatewayCapability({ product: 'dictation', operation: 'dictation_live', model: 'live_stt', tools: [] }, merged).allowed).toBe(true);
    expect(authorizeGatewayCapability({ product: 'interview', operation: 'interview_live', model: 'live_voice', tools: ['report_question'] }, merged).allowed).toBe(true);
    expect(authorizeGatewayCapability({ product: 'web', operation: 'flow_live', model: 'live_stt', tools: [] }, merged).allowed).toBe(false);
    expect(authorizeGatewayCapability({ product: 'dictation', operation: 'dictation_live', model: 'live_stt', tools: ['report_question'] }, merged).allowed).toBe(false);
  });

  it('uses the shared pool for enrolled Live products without silently enrolling Coatcard', async () => {
    const selectCredential = vi.fn().mockResolvedValue(credentialId);
    const wiring = createGatewayLiveWiring({ selectCredential, poolMode: () => 'enforce' });
    const flow = await wiring.prepareLive({ user: { product: 'flow' }, profile: wiring.profiles.flow.flow_live,
      input: { operation: 'flow_live', model: 'live_stt' } });
    const coatcard = await wiring.prepareLive({ user: { product: 'coatcard' }, profile: wiring.profiles.coatcard.coatcard_live,
      input: { operation: 'coatcard_live', model: 'live_voice' } });
    expect(flow.credentialPoolProduct).toBe('shared');
    expect(coatcard).not.toHaveProperty('credentialPoolProduct');
    expect(selectCredential.mock.calls).toEqual([[{ product: 'shared' }], [{ product: 'coatcard' }]]);
  });

  it('wires Coatcard voice without tools, cross-product access, or relaxed admission', async () => {
    const selectCredential = vi.fn().mockResolvedValue(credentialId);
    const wiring = createGatewayLiveWiring({ selectCredential });
    const input = { operation: 'coatcard_live', model: 'live_voice', tools: [] };
    const user = { product: 'coatcard' };
    const profile = wiring.profiles.coatcard.coatcard_live;
    expect(authorizeGatewayCapability({ ...user, ...input }, wiring.profiles).allowed).toBe(true);
    expect(authorizeGatewayCapability({ ...input, product: 'web' }, wiring.profiles).allowed).toBe(false);
    expect(authorizeGatewayCapability({ ...user, ...input, tools: ['report_question'] }, wiring.profiles).allowed).toBe(false);
    expect(authorizeGatewayCapability({ ...user, ...input, model: 'live_stt' }, wiring.profiles).allowed).toBe(false);
    const prepared = await wiring.prepareLive({ user, profile, input });
    expect(selectCredential).toHaveBeenCalledExactlyOnceWith(user);
    expect(prepared.reservation).toMatchObject({
      limits: { requests: 30, tokens: 600_000, concurrent: 2 },
      units: { requests: 1, tokens: 30_000, concurrent: 1 },
    });
    expect(profile.live.config).toMatchObject({
      responseModalities: ['AUDIO'], inputTranscription: true, outputTranscription: true,
    });
  });

  it('throws when a live profile collides with an HTTP profile name', () => {
    const colliding = { web: { web_chat: LIVE_CAPABILITY_PROFILES.flow.flow_live } };
    expect(() => mergeLiveProfiles(GATEWAY_CAPABILITY_PROFILES, colliding)).toThrow(/collides/);
  });

  it('prepares a live session with valid quota lease and selects a credential for the product', async () => {
    const selectCredential = vi.fn().mockResolvedValue(credentialId);
    const wiring = createGatewayLiveWiring({ selectCredential });
    const profile = wiring.profiles.interview.interview_live;
    const prepared = await wiring.prepareLive({
      user: { product: 'interview', email: 'u@test.com', installationId: 'i-1' },
      profile,
      input: { operation: 'interview_live', model: 'live_voice' },
    });

    expect(selectCredential).toHaveBeenCalledWith({ product: 'interview' });
    expect(prepared).toMatchObject({
      credentialId,
      limits: profile.live.limits,
      reservation: {
        limits: profile.limits,
        units: { requests: 1, tokens: profile.estimatedTokens, concurrent: 1 },
        quotaTtlSeconds: profile.quotaTtlSeconds,
        leaseTtlSeconds: profile.leaseTtlSeconds,
      },
    });
    const minLeaseMs = profile.live.limits.maxSessionMs + profile.live.limits.ticketTtlMs + profile.live.limits.upstreamCloseTimeoutMs + 30_000;
    expect(prepared.reservation.leaseTtlSeconds * 1000).toBeGreaterThanOrEqual(minLeaseMs);
  });

  it('returns null from prepareLive when no credential is available or profile is not live', async () => {
    const wiring = createGatewayLiveWiring({ selectCredential: async () => null });
    expect(await wiring.prepareLive({
      user: { product: 'dictation' },
      profile: wiring.profiles.dictation.dictation_live,
      input: { operation: 'dictation_live', model: 'live_stt' },
    })).toBeNull();

    const wiringWithCred = createGatewayLiveWiring({ selectCredential: async () => credentialId });
    expect(await wiringWithCred.prepareLive({
      user: { product: 'web' },
      profile: wiringWithCred.profiles.web.web_chat,
      input: { operation: 'web_chat', model: 'text_fast' },
    })).toBeNull();
  });

  it('constructs an upstream with provider model, live config, and credential lease', () => {
    const createUpstreamImpl = vi.fn().mockReturnValue({ connect: vi.fn(), sendFrame: vi.fn(), onFrame: vi.fn(), close: vi.fn(), abort: vi.fn() });
    const wiring = createGatewayLiveWiring({ createUpstreamImpl });
    const profile = wiring.profiles.interview.interview_live;
    const credentialLease = { leaseToken: 'lease-1' };

    wiring.createUpstream({
      handle: {
        product: 'interview',
        operation: 'interview_live',
        model: 'live_voice',
        tools: ['report_question'],
        credentialId,
        credentialLease,
        limits: profile.live.limits,
      },
    });

    expect(createUpstreamImpl).toHaveBeenCalledWith({
      credentialId,
      credentialLease,
      providerModel: 'gemini-3.8-live',
      config: profile.live.config,
      closeTimeoutMs: profile.live.limits.upstreamCloseTimeoutMs,
    });
    wiring.createUpstream({ handle: { product: 'interview', operation: 'interview_live', model: 'live_voice',
      credentialId, credentialLease, limits: profile.live.limits, tools: [] } });
    expect(createUpstreamImpl.mock.lastCall[0].config.toolDeclarations).toEqual([]);
    expect(profile.live.config.toolDeclarations.map(tool => tool.name)).toEqual(['report_question']);
  });
});
