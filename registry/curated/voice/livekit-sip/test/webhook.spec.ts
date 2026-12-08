/**
 * LiveKit webhooks: the pack's synchronous check gives the verdict livekit-server-sdk's `WebhookReceiver.receive` gives,
 * for tokens the SDK's `AccessToken` mints and tokens signed by hand: a good token, a changed body, another secret,
 * another issuer, an expired token (inside and past the clock tolerance), a token not yet valid, no expiry, HS512, no
 * signature, a wrong checksum and no header. A verified body reads as a SIP participant's join or leave, its enums as
 * names or numbers; any other event or participant reads as nothing.
 */
import { createHash, createHmac } from 'node:crypto';
import { AccessToken, WebhookReceiver } from 'livekit-server-sdk';
import { describe, expect, it } from 'vitest';
import { readSipParticipantEvent, verifyLiveKitWebhook, webhookAuthorization } from '../src/webhook.js';

const KEYS = { apiKey: 'APIfixturekey', apiSecret: 'fixture-secret-long-enough-for-an-hs256-key' };

/** A participant_left webhook of a SIP caller, as LiveKit writes it (protobuf JSON, enums by name). */
const BODY = JSON.stringify({
  event: 'participant_left',
  id: 'EV_fixture',
  createdAt: '1765180800',
  room: { sid: 'RM_fixture', name: 'call-room' },
  participant: {
    sid: 'PA_fixture',
    identity: 'sip-caller',
    kind: 'SIP',
    attributes: { 'sip.callID': 'SCL_fixture', 'sip.phoneNumber': '+15550100123', 'sip.trunkPhoneNumber': '+15550100999', 'sip.callStatus': 'hangup' },
    disconnectReason: 'CLIENT_INITIATED',
  },
});

/** The base64 SHA-256 of a body, as LiveKit's `sha256` claim holds it. */
const checksum = (text: string): string => createHash('sha256').update(text).digest('base64');

/** The current time in JWT seconds. */
const nowSeconds = (): number => Math.floor(Date.now() / 1000);

/** A token signed by hand with the given claims, algorithm and secret. */
function signed(claims: Record<string, unknown>, alg: 'HS256' | 'HS384' | 'HS512' | 'none' = 'HS256', secret = KEYS.apiSecret): string {
  const header = Buffer.from(JSON.stringify({ alg, typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  if (alg === 'none') return `${header}.${payload}.`;
  const hash = { HS256: 'sha256', HS384: 'sha384', HS512: 'sha512' }[alg];
  return `${header}.${payload}.${createHmac(hash, secret).update(`${header}.${payload}`).digest('base64url')}`;
}

/** A token the SDK mints for a body, as LiveKit's server does. */
async function minted(text: string, keys: { apiKey: string; apiSecret: string } = KEYS): Promise<string> {
  const token = new AccessToken(keys.apiKey, keys.apiSecret, { ttl: '10m' });
  token.sha256 = checksum(text);
  return token.toJwt();
}

const claims = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ iss: KEYS.apiKey, exp: nowSeconds() + 600, nbf: nowSeconds() - 1, sha256: checksum(BODY), ...extra });

const CASES: Array<{ name: string; token: () => Promise<string | undefined> | string | undefined; body?: string; valid: boolean }> = [
  { name: 'a token the SDK minted for the body', token: () => minted(BODY), valid: true },
  { name: 'a body changed after it was signed', token: () => minted(BODY), body: BODY.replace('CLIENT_INITIATED', 'ROOM_DELETED'), valid: false },
  { name: 'a token signed with another secret', token: () => minted(BODY, { apiKey: KEYS.apiKey, apiSecret: 'another-secret-long-enough-for-hs256-keys' }), valid: false },
  { name: 'a token another API key issued', token: () => minted(BODY, { apiKey: 'APIanotherkey', apiSecret: KEYS.apiSecret }), valid: false },
  { name: 'a token that expired inside the clock tolerance', token: () => signed(claims({ exp: nowSeconds() - 3 })), valid: true },
  { name: 'a token that expired past the clock tolerance', token: () => signed(claims({ exp: nowSeconds() - 60 })), valid: false },
  { name: 'a token not yet valid past the clock tolerance', token: () => signed(claims({ nbf: nowSeconds() + 60 })), valid: false },
  { name: 'a token not yet valid inside the clock tolerance', token: () => signed(claims({ nbf: nowSeconds() + 3 })), valid: true },
  { name: 'a token with no expiry', token: () => signed(claims({ exp: undefined })), valid: false },
  { name: 'a token with no issuer', token: () => signed(claims({ iss: undefined })), valid: false },
  { name: 'a token signed with HS512', token: () => signed(claims(), 'HS512'), valid: true },
  { name: 'a token with no signature', token: () => signed(claims(), 'none'), valid: false },
  { name: 'a token whose checksum names another body', token: () => signed(claims({ sha256: checksum('{}') })), valid: false },
  { name: 'no header', token: () => undefined, valid: false },
];

describe('verifyLiveKitWebhook', () => {
  it.each(CASES)('gives the SDK verdict for $name', async ({ token, body = BODY, valid }) => {
    const header = await token();
    const sdk = await new WebhookReceiver(KEYS.apiKey, KEYS.apiSecret).receive(body, header).then(() => true, () => false);
    const ours = verifyLiveKitWebhook(body, header, KEYS);
    expect({ sdk, ours: ours.valid }).toEqual({ sdk: valid, ours: valid });
    // A refusal's reason names no content of the body.
    if (!ours.valid) expect(ours.error).not.toMatch(/\+1555|sip-caller|call-room/);
  });

  it('refuses every webhook when the key or the secret is missing', async () => {
    const header = await minted(BODY);
    expect(verifyLiveKitWebhook(BODY, header, { apiKey: KEYS.apiKey, apiSecret: '' })).toEqual({ valid: false, error: 'LiveKit API key and secret are required' });
    expect(verifyLiveKitWebhook(BODY, header, { apiKey: '', apiSecret: KEYS.apiSecret }).valid).toBe(false);
  });

  it('verifies a body received as bytes as the same body received as text', async () => {
    const header = await minted(BODY);
    expect(verifyLiveKitWebhook(Buffer.from(BODY), header, KEYS)).toEqual({ valid: true });
  });
});

describe('webhookAuthorization', () => {
  it('reads the Authorize header by any case, and refuses one repeated', () => {
    expect(webhookAuthorization({ Authorize: 'token-a' })).toBe('token-a');
    expect(webhookAuthorization({ authorize: 'token-b', 'content-type': 'application/webhook+json' })).toBe('token-b');
    expect(webhookAuthorization({ authorize: ['token-a', 'token-b'] })).toBeUndefined();
    expect(webhookAuthorization({ authorization: 'Bearer token' })).toBeUndefined();
  });
});

describe('readSipParticipantEvent', () => {
  it("reads a SIP caller's leave with its room, identity, attributes and disconnect reason", () => {
    expect(readSipParticipantEvent(BODY)).toEqual({
      event: 'participant_left',
      id: 'EV_fixture',
      room: 'call-room',
      identity: 'sip-caller',
      attributes: { 'sip.callID': 'SCL_fixture', 'sip.phoneNumber': '+15550100123', 'sip.trunkPhoneNumber': '+15550100999', 'sip.callStatus': 'hangup' },
      disconnectReason: 1,
    });
  });

  it('reads enums written as numbers, a join with no disconnect reason, and an aborted connection as a leave', () => {
    const event = (fields: Record<string, unknown>, participant: Record<string, unknown> = {}) =>
      JSON.stringify({ event: 'participant_joined', room: { name: 'call-room' }, participant: { identity: 'sip-caller', kind: 3, attributes: {}, ...participant }, ...fields });
    expect(readSipParticipantEvent(event({}))).toEqual({ event: 'participant_joined', room: 'call-room', identity: 'sip-caller', attributes: {} });
    expect(readSipParticipantEvent(event({ event: 'participant_left' }, { disconnectReason: 12 }))).toMatchObject({ event: 'participant_left', disconnectReason: 12 });
    expect(readSipParticipantEvent(event({ event: 'participant_connection_aborted' }, { disconnectReason: 'MEDIA_FAILURE' }))).toMatchObject({ event: 'participant_left', disconnectReason: 15 });
  });

  it('reads nothing for another event, another kind of participant, or a body that is not an event', () => {
    expect(readSipParticipantEvent(JSON.stringify({ event: 'room_finished', room: { name: 'call-room' } }))).toBeUndefined();
    expect(readSipParticipantEvent(BODY.replace('"kind":"SIP"', '"kind":"STANDARD"'))).toBeUndefined();
    expect(readSipParticipantEvent('not json')).toBeUndefined();
    expect(readSipParticipantEvent(JSON.stringify({ event: 'participant_left', room: { name: 'call-room' } }))).toBeUndefined();
  });
});
