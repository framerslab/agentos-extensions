/**
 * @fileoverview LiveKit webhooks, verified and read synchronously, as AgentOS calls a provider's `verifyWebhook` and
 * `parseWebhookEvent`. LiveKit signs each webhook with a JWT in its `Authorize` header: HMAC-signed with the project's
 * API secret, issued by its API key, carrying an `exp`, and a `sha256` claim that holds the base64 SHA-256 of the body.
 * livekit-server-sdk's `WebhookReceiver.receive` checks that asynchronously (jose's `jwtVerify` with the API key as
 * issuer, `exp` required and ten seconds of clock tolerance); this module checks the same with `node:crypto`, and
 * accepts and refuses what `WebhookReceiver.receive` does (the parity cases in `test/webhook.spec.ts`).
 *
 * A webhook body is the call's content (the caller's number, its SIP headers): nothing here logs it.
 *
 * @module @framers/agentos-ext-voice-livekit-sip/webhook
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/** The header LiveKit puts a webhook's token in (`Authorize`, read case-insensitively). */
export const LIVEKIT_WEBHOOK_HEADER = 'authorize';

/** How far a token's times may be off the receiver's clock, in seconds: livekit-server-sdk's default. */
export const LIVEKIT_WEBHOOK_CLOCK_TOLERANCE_SECONDS = 10;

/** The HMAC algorithms a token may name, and their hashes: those jose accepts for a symmetric key. */
const HMAC_HASHES: Readonly<Record<string, string>> = { HS256: 'sha256', HS384: 'sha384', HS512: 'sha512' };

/** The project's API key and secret, which sign its webhooks. */
export interface LiveKitWebhookKeys {
  /** The API key: the token's issuer. */
  apiKey: string;
  /** The API secret: the token's HMAC key. Never logged. */
  apiSecret: string;
}

/** A webhook's verdict: valid, or refused with a reason that names no content. */
export type LiveKitWebhookVerdict = { valid: true } | { valid: false; error: string };

/** A base64url segment's bytes, or `undefined` when it is not base64url. */
function base64url(segment: string): Buffer | undefined {
  return /^[A-Za-z0-9_-]+$/.test(segment) ? Buffer.from(segment, 'base64url') : undefined;
}

/** A segment's JSON object, or `undefined`. */
function jsonObject(segment: string): Record<string, unknown> | undefined {
  const bytes = base64url(segment);
  if (!bytes) return undefined;
  try {
    const value: unknown = JSON.parse(bytes.toString('utf8'));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a claim is a finite number, as a JWT's NumericDate is. */
function numericDate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Verifies a LiveKit webhook: its `Authorize` token's HMAC signature with the API secret, its issuer (the API key), its
 * `exp` and `nbf` within the clock tolerance, and its `sha256` claim against the body. Fails closed: a missing key or
 * secret, a missing or malformed token, an algorithm other than HS256, HS384 or HS512, or a `crit` header refuses it.
 *
 * @param body - The webhook's body, exactly as received.
 * @param authorization - The `Authorize` header's value.
 * @param keys - The project's API key and secret.
 * @param options - `now`, the receiver's clock in epoch milliseconds (default `Date.now()`), and the tolerance in seconds.
 * @returns `{ valid: true }`, or `{ valid: false, error }` with a reason that names no content.
 */
export function verifyLiveKitWebhook(
  body: string | Buffer,
  authorization: string | undefined,
  keys: LiveKitWebhookKeys,
  options: { now?: number; clockToleranceSeconds?: number } = {},
): LiveKitWebhookVerdict {
  if (!keys.apiKey || !keys.apiSecret) return { valid: false, error: 'LiveKit API key and secret are required' };
  if (!authorization) return { valid: false, error: 'authorization header is empty' };
  const segments = authorization.split('.');
  if (segments.length !== 3) return { valid: false, error: 'malformed token' };
  const [headerSegment, payloadSegment, signatureSegment] = segments as [string, string, string];
  const header = jsonObject(headerSegment);
  const payload = jsonObject(payloadSegment);
  const signature = base64url(signatureSegment);
  if (!header || !payload || !signature) return { valid: false, error: 'malformed token' };
  const hash = typeof header.alg === 'string' ? HMAC_HASHES[header.alg] : undefined;
  if (!hash) return { valid: false, error: 'unsupported token algorithm' };
  if ('crit' in header) return { valid: false, error: 'unsupported token header' };
  const expected = createHmac(hash, keys.apiSecret).update(`${headerSegment}.${payloadSegment}`).digest();
  if (expected.length !== signature.length || !timingSafeEqual(expected, signature)) return { valid: false, error: 'signature mismatch' };

  const now = Math.floor((options.now ?? Date.now()) / 1000);
  const tolerance = options.clockToleranceSeconds ?? LIVEKIT_WEBHOOK_CLOCK_TOLERANCE_SECONDS;
  if (payload.iss !== keys.apiKey) return { valid: false, error: 'unexpected token issuer' };
  if (!numericDate(payload.exp)) return { valid: false, error: 'token has no expiry' };
  if (payload.exp <= now - tolerance) return { valid: false, error: 'token expired' };
  if (payload.nbf !== undefined && (!numericDate(payload.nbf) || payload.nbf > now + tolerance)) return { valid: false, error: 'token not yet valid' };
  if (payload.iat !== undefined && !numericDate(payload.iat)) return { valid: false, error: 'malformed token' };
  const digest = createHash('sha256').update(body).digest('base64');
  if (payload.sha256 !== digest) return { valid: false, error: 'sha256 checksum of body does not match' };
  return { valid: true };
}

/** The `Authorize` header of a request's headers, read case-insensitively; a repeated header is refused. */
export function webhookAuthorization(headers: Record<string, string | string[] | undefined>): string | undefined {
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== LIVEKIT_WEBHOOK_HEADER) continue;
    return typeof value === 'string' ? value : undefined;
  }
  return undefined;
}

/** LiveKit's `ParticipantInfo.Kind` of a SIP participant. */
const PARTICIPANT_KIND_SIP = 3;

/** LiveKit's `DisconnectReason` names, by their number (livekit_models.proto). */
const DISCONNECT_REASONS: Readonly<Record<string, number>> = {
  UNKNOWN_REASON: 0, CLIENT_INITIATED: 1, DUPLICATE_IDENTITY: 2, SERVER_SHUTDOWN: 3, PARTICIPANT_REMOVED: 4,
  ROOM_DELETED: 5, STATE_MISMATCH: 6, JOIN_FAILURE: 7, MIGRATION: 8, SIGNAL_CLOSE: 9, ROOM_CLOSED: 10,
  USER_UNAVAILABLE: 11, USER_REJECTED: 12, SIP_TRUNK_FAILURE: 13, CONNECTION_TIMEOUT: 14, MEDIA_FAILURE: 15,
};

/** A SIP participant a webhook names: its room, its identity, its attributes and, when it left, why. */
export interface LiveKitSipParticipantEvent {
  /** `participant_joined`, or `participant_left` (`participant_connection_aborted` reads as a leave). */
  event: 'participant_joined' | 'participant_left';
  /** The webhook's id, which LiveKit keeps across a redelivery. */
  id?: string;
  /** The room's name. */
  room: string;
  /** The participant's identity. */
  identity: string;
  /** The participant's attributes (`sip.callID`, `sip.phoneNumber`, ...): content, never logged. */
  attributes: Readonly<Record<string, string>>;
  /** Why it left, as LiveKit's `DisconnectReason` number, when it did. */
  disconnectReason?: number;
}

/**
 * Reads a verified webhook body as an event of a SIP participant joining or leaving a room. Any other event, a
 * participant of another kind, or a body that is not such an event reads as `undefined`. LiveKit writes protobuf JSON:
 * enums as their names (`"SIP"`, `"CLIENT_INITIATED"`) or as numbers, both read here.
 */
export function readSipParticipantEvent(body: string | Buffer): LiveKitSipParticipantEvent | undefined {
  let value: unknown;
  try {
    value = JSON.parse(typeof body === 'string' ? body : body.toString('utf8'));
  } catch {
    return undefined;
  }
  if (value === null || typeof value !== 'object') return undefined;
  const event = (value as { event?: unknown }).event;
  const kind = event === 'participant_connection_aborted' ? 'participant_left' : event;
  if (kind !== 'participant_joined' && kind !== 'participant_left') return undefined;
  const room = (value as { room?: { name?: unknown } }).room?.name;
  const participant = (value as { participant?: Record<string, unknown> }).participant;
  if (typeof room !== 'string' || !room || !participant || typeof participant.identity !== 'string' || !participant.identity) return undefined;
  if (participant.kind !== 'SIP' && participant.kind !== PARTICIPANT_KIND_SIP) return undefined;
  const attributes: Record<string, string> = {};
  const raw = participant.attributes;
  if (raw && typeof raw === 'object') {
    for (const [name, attribute] of Object.entries(raw as Record<string, unknown>)) if (typeof attribute === 'string') attributes[name] = attribute;
  }
  const reason = participant.disconnectReason;
  const disconnectReason = typeof reason === 'number' ? reason : typeof reason === 'string' ? DISCONNECT_REASONS[reason] : undefined;
  const id = (value as { id?: unknown }).id;
  return {
    event: kind,
    ...(typeof id === 'string' && id ? { id } : {}),
    room,
    identity: participant.identity,
    attributes,
    ...(kind === 'participant_left' && disconnectReason !== undefined ? { disconnectReason } : {}),
  };
}
