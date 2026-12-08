/**
 * The LiveKit SIP provider on a structural fake of livekit-server-sdk that records each call: it dials through the
 * outbound trunk with the documented options and reports the dial's answer, busy, no answer or failure; hangs up and
 * rejects by removing the SIP participant (one already gone counts as removed); transfers cold to `tel:` or `sip:`
 * and refuses a warm transfer, another destination, a caller id or an out-of-range ringing time before any request;
 * names the package when the SDK is missing and tries the import again. Through a `CallManager`, signed webhooks of a
 * SIP caller joining and leaving admit and end the call, a forged one changes nothing, and the join of a participant
 * the provider dialled is not a new call.
 */
import { createHash } from 'node:crypto';
import { AccessToken } from 'livekit-server-sdk';
import { CallManager, type NormalizedCallEvent, type WebhookContext } from '@framers/agentos';
import { describe, expect, it, vi } from 'vitest';
import { LiveKitSipProvider, LIVEKIT_SIP_PROVIDER_NAME, parseSipCallKey, sipCallKey, type LiveKitServerSdkLike } from '../src/LiveKitSipProvider.js';

const KEYS = { apiKey: 'APIfixturekey', apiSecret: 'fixture-secret-long-enough-for-an-hs256-key' };
const URL = 'https://fixture.livekit.example';

/** A fake livekit-server-sdk that records every call, its dials answered by `dial`. */
function fakeSdk(dial: () => Promise<unknown> = async () => ({ participantIdentity: 'sip-call', sipCallId: 'SCL_fixture' })) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const removal = { error: undefined as unknown };
  const sdk: LiveKitServerSdkLike = {
    SipClient: class {
      constructor(host: string, apiKey?: string, secret?: string) { calls.push({ method: 'SipClient', args: [host, apiKey === KEYS.apiKey, secret === KEYS.apiSecret] }); }
      createSipParticipant(...args: unknown[]) { calls.push({ method: 'createSipParticipant', args }); return dial(); }
      async transferSipParticipant(...args: unknown[]) { calls.push({ method: 'transferSipParticipant', args }); }
    },
    RoomServiceClient: class {
      constructor(host: string) { calls.push({ method: 'RoomServiceClient', args: [host] }); }
      async removeParticipant(...args: unknown[]) {
        calls.push({ method: 'removeParticipant', args });
        if (removal.error) throw removal.error;
      }
    },
  };
  const importer = vi.fn(async (specifier: string) => {
    if (specifier !== 'livekit-server-sdk') throw new Error('unexpected import');
    return sdk;
  });
  return { calls, removal, importer };
}

/** A provider on the fake SDK, its dial outcomes collected. */
function provider(options: { dial?: () => Promise<unknown>; outboundTrunkId?: string } = {}) {
  const fake = fakeSdk(options.dial);
  const events: NormalizedCallEvent[] = [];
  const instance = new LiveKitSipProvider({
    url: URL, ...KEYS, outboundTrunkId: 'outboundTrunkId' in options ? options.outboundTrunkId : 'ST_outbound',
    importer: fake.importer, onEvent: (event) => events.push(event),
  });
  return { ...fake, events, provider: instance };
}

/** A SIP participant's join or leave, as LiveKit posts it, signed by `keys`. */
async function webhook(event: 'participant_joined' | 'participant_left', identity: string, extra: Record<string, unknown> = {}, keys = KEYS): Promise<WebhookContext> {
  const body = JSON.stringify({
    event,
    id: `EV_${event}_${identity}`,
    room: { sid: 'RM_fixture', name: 'call-room' },
    participant: { sid: 'PA_fixture', identity, kind: 'SIP', attributes: { 'sip.callID': 'SCL_in', 'sip.phoneNumber': '+15550100123', 'sip.trunkPhoneNumber': '+15550100999' }, ...extra },
  });
  const token = new AccessToken(keys.apiKey, keys.apiSecret, { ttl: '10m' });
  token.sha256 = createHash('sha256').update(body).digest('base64');
  return { method: 'POST', url: 'https://host.example/livekit/webhook', headers: { authorize: await token.toJwt(), 'content-type': 'application/webhook+json' }, body };
}

describe('LiveKitSipProvider commands', () => {
  it('dials through the outbound trunk with the documented options and reports the answer', async () => {
    const f = provider();
    const result = await f.provider.initiateCall({ callId: 'call-1', fromNumber: '+15550100999', toNumber: '+15550100123', mode: 'conversation', webhookUrl: 'https://host.example/hook' });
    expect(result).toEqual({ providerCallId: sipCallKey('call-call-1', 'sip-call-1'), success: true });
    expect(parseSipCallKey(result.providerCallId)).toEqual({ room: 'call-call-1', identity: 'sip-call-1' });
    expect(f.calls[0]).toEqual({ method: 'SipClient', args: [URL, true, true] });
    expect(f.calls[1]).toEqual({
      method: 'createSipParticipant',
      args: ['ST_outbound', '+15550100123', 'call-call-1', { participantIdentity: 'sip-call-1', fromNumber: '+15550100999', waitUntilAnswered: true, ringingTimeout: 30 }],
    });
    await vi.waitFor(() => expect(f.events).toHaveLength(1));
    expect(f.events[0]).toMatchObject({ kind: 'call-answered', providerCallId: result.providerCallId, provider: LIVEKIT_SIP_PROVIDER_NAME });
  });

  it.each([
    [486, 'call-busy'],
    [600, 'call-busy'],
    [480, 'call-no-answer'],
    [487, 'call-no-answer'],
    [503, 'call-failed'],
  ] as const)('reports a dial that fails with SIP %i as %s', async (status, kind) => {
    const f = provider({ dial: async () => { throw Object.assign(new Error('sip call failed'), { sipStatusCode: status }); } });
    await f.provider.initiateCall({ callId: 'call-2', fromNumber: '', toNumber: '+15550100123', mode: 'conversation', webhookUrl: 'https://host.example/hook' });
    await vi.waitFor(() => expect(f.events).toHaveLength(1));
    expect(f.events[0]).toMatchObject({ kind, ...(kind === 'call-failed' ? { reason: `sip-${status}` } : {}) });
  });

  it('fails a dial with no outbound trunk before importing the SDK', async () => {
    const f = provider({ outboundTrunkId: undefined });
    expect(await f.provider.initiateCall({ callId: 'call-3', fromNumber: '', toNumber: '+15550100123', mode: 'notify', webhookUrl: 'https://host.example/hook' })).toMatchObject({ success: false });
    expect(f.importer).not.toHaveBeenCalled();
  });

  it('hangs up and rejects by removing the SIP participant, and counts one already gone as removed', async () => {
    const f = provider();
    const id = sipCallKey('call-room', 'sip caller/1');
    await f.provider.hangupCall({ providerCallId: id });
    f.removal.error = Object.assign(new Error('participant not found'), { code: 'not_found', status: 404 });
    await f.provider.rejectCall({ providerCallId: id });
    expect(f.calls.filter(({ method }) => method === 'removeParticipant').map(({ args }) => args)).toEqual([['call-room', 'sip caller/1'], ['call-room', 'sip caller/1']]);
    f.removal.error = Object.assign(new Error('unavailable'), { code: 'unavailable', status: 503 });
    await expect(f.provider.hangupCall({ providerCallId: id })).rejects.toThrow('unavailable');
    await expect(f.provider.hangupCall({ providerCallId: 'not-a-livekit-call' })).rejects.toThrow(TypeError);
  });

  it('transfers cold to a tel: number or a sip: URI, and refuses anything else before any request', async () => {
    const f = provider();
    const id = sipCallKey('call-room', 'sip-caller');
    await f.provider.transferCall({ providerCallId: id, to: '+15550100777', mode: 'cold', ringingTimeoutMs: 29_500, playDialtone: true });
    await f.provider.transferCall({ providerCallId: id, to: 'sip:desk@pbx.example.com', mode: 'cold' });
    expect(f.calls.filter(({ method }) => method === 'transferSipParticipant').map(({ args }) => args)).toEqual([
      ['call-room', 'sip-caller', 'tel:+15550100777', { playDialtone: true, ringingTimeout: 30 }],
      ['call-room', 'sip-caller', 'sip:desk@pbx.example.com', {}],
    ]);
    const before = f.calls.length;
    await expect(f.provider.transferCall({ providerCallId: id, to: '+15550100777', mode: 'warm' as 'cold' })).rejects.toThrow(TypeError);
    await expect(f.provider.transferCall({ providerCallId: id, to: '5550100777', mode: 'cold' })).rejects.toThrow(TypeError);
    await expect(f.provider.transferCall({ providerCallId: id, to: 'sip:desk@pbx.example.com', mode: 'cold', callerId: '+15550100999' })).rejects.toThrow(TypeError);
    await expect(f.provider.transferCall({ providerCallId: id, to: 'sip:desk@pbx.example.com', mode: 'cold', ringingTimeoutMs: 601_000 })).rejects.toThrow(TypeError);
    expect(f.calls).toHaveLength(before);
    expect([...f.provider.capabilities].sort()).toEqual(['reject', 'transfer']);
  });

  it('names the package when the SDK is missing, and imports it again on the next call', async () => {
    let attempts = 0;
    const fake = fakeSdk();
    const instance = new LiveKitSipProvider({
      url: URL, ...KEYS, outboundTrunkId: 'ST_outbound',
      importer: async (specifier) => {
        attempts += 1;
        if (attempts === 1) throw new Error(`Cannot find package '${specifier}'`);
        return fake.importer(specifier);
      },
    });
    const id = sipCallKey('call-room', 'sip-caller');
    await expect(instance.hangupCall({ providerCallId: id })).rejects.toThrow(/livekit-server-sdk/);
    await instance.hangupCall({ providerCallId: id });
    expect(attempts).toBe(2);
  });

  it('refuses options it cannot use', () => {
    expect(() => new LiveKitSipProvider({ url: URL, apiKey: KEYS.apiKey, apiSecret: '' })).toThrow(TypeError);
    expect(() => new LiveKitSipProvider({ url: URL, ...KEYS, ringingTimeoutSeconds: 81 })).toThrow(TypeError);
  });
});

describe('LiveKitSipProvider webhooks through a CallManager', () => {
  it('admits a SIP caller from a signed join, takes it as answered, ends the call from a signed leave, and changes nothing for a forged one', async () => {
    const manager = new CallManager({ provider: { provider: 'custom', name: LIVEKIT_SIP_PROVIDER_NAME }, inboundPolicy: 'open' });
    const fake = fakeSdk();
    const instance = new LiveKitSipProvider({ url: URL, ...KEYS, importer: fake.importer, onEvent: (event) => manager.processNormalizedEvent(event) });
    const f = { ...fake, provider: instance };
    manager.registerProvider(f.provider);
    try {
      const forged = await webhook('participant_joined', 'sip-caller', {}, { apiKey: KEYS.apiKey, apiSecret: 'another-secret-long-enough-for-hs256-keys' });
      expect(f.provider.verifyWebhook(forged).valid).toBe(false);
      expect(f.provider.parseWebhookEvent(forged).events).toEqual([]);
      manager.processWebhook(LIVEKIT_SIP_PROVIDER_NAME, forged);
      expect(manager.getActiveCalls()).toEqual([]);

      manager.processWebhook(LIVEKIT_SIP_PROVIDER_NAME, await webhook('participant_joined', 'sip-caller'));
      await vi.waitFor(() => expect(manager.getActiveCalls()).toHaveLength(1));
      const [call] = manager.getActiveCalls();
      expect(call).toMatchObject({ provider: LIVEKIT_SIP_PROVIDER_NAME, providerCallId: sipCallKey('call-room', 'sip-caller'), direction: 'inbound' });
      // The manager answers the admitted call; the provider reports the answer, with no request to LiveKit.
      await vi.waitFor(() => expect(['answered', 'active', 'listening']).toContain(manager.getCall(call!.callId)?.state));
      expect(fake.calls).toEqual([]);

      manager.processWebhook(LIVEKIT_SIP_PROVIDER_NAME, await webhook('participant_left', 'sip-caller', { disconnectReason: 'CLIENT_INITIATED' }));
      expect(manager.getCall(call!.callId)?.state).toBe('hangup-user');
    } finally {
      manager.dispose();
    }
  });

  it('reads a leave by its disconnect reason, and the join of a participant it dialled as no new call', async () => {
    const f = provider();
    const read = async (event: 'participant_joined' | 'participant_left', identity: string, extra: Record<string, unknown> = {}) =>
      f.provider.parseWebhookEvent(await webhook(event, identity, extra)).events.map(({ kind }) => kind);
    expect(await read('participant_left', 'sip-a', { disconnectReason: 'USER_REJECTED' })).toEqual(['call-busy']);
    expect(await read('participant_left', 'sip-a', { disconnectReason: 'USER_UNAVAILABLE' })).toEqual(['call-no-answer']);
    expect(await read('participant_left', 'sip-a', { disconnectReason: 'SIP_TRUNK_FAILURE' })).toEqual(['call-failed']);
    expect(await read('participant_left', 'sip-a', { disconnectReason: 'PARTICIPANT_REMOVED' })).toEqual(['call-completed']);
    expect(await read('participant_joined', 'sip-a')).toEqual(['call-incoming']);

    const dialled = provider({ dial: () => new Promise(() => {}) });
    await dialled.provider.initiateCall({ callId: 'room', fromNumber: '', toNumber: '+15550100123', mode: 'conversation', webhookUrl: 'https://host.example/hook' });
    // The dialled participant joins `call-room` as `sip-room`: the dial under way, not an inbound call.
    expect(dialled.provider.parseWebhookEvent(await webhook('participant_joined', 'sip-room')).events).toEqual([]);
  });
});
