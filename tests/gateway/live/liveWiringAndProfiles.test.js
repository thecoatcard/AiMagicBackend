import { describe, expect, it, vi } from 'vitest';
import {
  authorizeGatewayCapability,
  GATEWAY_CAPABILITY_PROFILES,
  GATEWAY_POLICY_VERSION,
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


  it('requires independent opt-in and declares Maya chat only for a session that selected it', () => {
    const createUpstreamImpl = vi.fn();
    const disabled = createGatewayLiveWiring({ createUpstreamImpl });
    const voiceBase = { product: 'coatcard', operation: 'coatcard_live', model: 'live_voice' };
    expect(authorizeGatewayCapability({ ...voiceBase, tools: ['maya_chat'] }, disabled.profiles).allowed).toBe(false);

    const enabled = createGatewayLiveWiring({ createUpstreamImpl, coatcardLiveEnabled: true });
    const profile = enabled.profiles.coatcard.coatcard_live;
    expect(authorizeGatewayCapability({ ...voiceBase, tools: ['maya_chat'] }, enabled.profiles).allowed).toBe(true);
    expect(authorizeGatewayCapability({ ...voiceBase, tools: [] }, enabled.profiles).allowed).toBe(true);
    const lease = { ...voiceBase, credentialId, credentialLease: { leaseToken: 'fixture' }, limits: profile.live.limits };
    enabled.createUpstream({ handle: { ...lease, tools: [] } });
    enabled.createUpstream({ handle: { ...lease, tools: ['maya_chat'] } });
    expect(createUpstreamImpl.mock.calls[0][0].config).toBe(LIVE_CAPABILITY_PROFILES.web.web_live.live.config);
    expect(createUpstreamImpl.mock.calls[1][0].config.toolDeclarations).toEqual([
      expect.objectContaining({ name: 'maya_chat', parameters: expect.objectContaining({ required: ['request'] }) }),
    ]);
    expect(createUpstreamImpl.mock.calls[1][0].config.systemInstruction).toContain('Use desktop approval cards for consent');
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
  });
});

describe('flow_voice live profile', () => {
  const merged = mergeLiveProfiles(GATEWAY_CAPABILITY_PROFILES, LIVE_CAPABILITY_PROFILES);
  const voice = LIVE_CAPABILITY_PROFILES.flow.flow_voice;

  it('is a live audio profile with only the flow_delegate tool and the shared policy version', () => {
    expect(voice.kind).toBe('live');
    expect(voice.version).toBe(GATEWAY_POLICY_VERSION);
    expect(voice.tools).toEqual(['flow_delegate']);
    expect(voice.live.config.responseModalities).toEqual(['AUDIO']);
    expect(voice.live.config.toolDeclarations.map(tool => tool.name)).toEqual(['flow_delegate']);
    expect(voice.live.config.toolDeclarations[0].parameters.required).toEqual(['request']);
    expect(voice.live.config.systemInstruction).toMatch(/untrusted/);
    expect(voice.limits.concurrent).toBeLessThanOrEqual(4);
  });

  it('is authorized for flow only, with the voice alias and only its tool', () => {
    const base = { product: 'flow', operation: 'flow_voice', model: 'live_voice' };
    expect(authorizeGatewayCapability({ ...base, tools: ['flow_delegate'] }, merged).allowed).toBe(true);
    expect(authorizeGatewayCapability({ ...base, tools: [] }, merged).allowed).toBe(true);
    expect(authorizeGatewayCapability({ ...base, tools: ['report_question'] }, merged).allowed).toBe(false);
    expect(authorizeGatewayCapability({ ...base, tools: ['google_search'] }, merged).allowed).toBe(false);
    expect(authorizeGatewayCapability({ ...base, model: 'live_stt', tools: [] }, merged).allowed).toBe(false);
    expect(authorizeGatewayCapability({ ...base, product: 'dictation', tools: ['flow_delegate'] }, merged).allowed).toBe(false);
    expect(authorizeGatewayCapability({ ...base, product: 'web', tools: ['flow_delegate'] }, merged).allowed).toBe(false);
  });

  it('leaves flow_live unchanged for transcription', () => {
    const live = LIVE_CAPABILITY_PROFILES.flow.flow_live;
    expect(live.tools).toEqual([]);
    expect(live.live.config.responseModalities).toEqual(['TEXT']);
    expect(live.live.config.toolDeclarations).toEqual([]);
  });

  it('prepares a session and gives the upstream the delegation tool only when it was requested', async () => {
    const createUpstreamImpl = vi.fn();
    const wiring = createGatewayLiveWiring({ selectCredential: vi.fn().mockResolvedValue(credentialId), createUpstreamImpl });
    const profile = wiring.profiles.flow.flow_voice;
    const prepared = await wiring.prepareLive({
      user: { product: 'flow', email: 'u@test.com', installationId: 'i-1' }, profile, input: { operation: 'flow_voice', model: 'live_voice' },
    });
    expect(prepared.providerModel).toMatch(/live/);
    expect(prepared.reservation.units.tokens).toBe(profile.estimatedTokens);
    const handle = { product: 'flow', operation: 'flow_voice', model: 'live_voice', credentialId, limits: profile.live.limits, ...prepared };
    wiring.createUpstream({ handle: { ...handle, tools: ['flow_delegate'] } });
    expect(createUpstreamImpl.mock.calls[0][0].config.toolDeclarations.map(tool => tool.name)).toEqual(['flow_delegate']);
    wiring.createUpstream({ handle: { ...handle, tools: [] } });
    expect(createUpstreamImpl.mock.calls[1][0].config.toolDeclarations).toEqual([]);
    expect(createUpstreamImpl.mock.calls[1][0].config.responseModalities).toEqual(['AUDIO']);
  });
});
