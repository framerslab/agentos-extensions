/**
 * @fileoverview A telephony provider for phone calls carried by LiveKit SIP: the phone side of each call is a SIP
 * participant in a LiveKit room, dialled through an outbound trunk or admitted by an inbound trunk and its dispatch
 * rule. The provider dials, hangs up, rejects and transfers through livekit-server-sdk's `SipClient` and
 * `RoomServiceClient`, imported on its first call, and reads LiveKit's webhooks, verified synchronously
 * ({@link verifyLiveKitWebhook}), for the joins and leaves of SIP participants.
 *
 * A call's `providerCallId` names its room and the SIP participant's identity (`<room>/<identity>`, each part
 * URI-encoded), so every command finds both. Phone numbers, SIP headers and webhook bodies are content: nothing here
 * logs them.
 *
 * @module @framers/agentos-ext-voice-livekit-sip/LiveKitSipProvider
 */

import { randomUUID } from 'node:crypto';
import type {
  AnswerCallInput,
  CallControlCapability,
  HangupCallInput,
  ICallControl,
  InitiateCallInput,
  InitiateCallResult,
  IVoiceCallProvider,
  NormalizedCallEvent,
  RejectCallInput,
  WebhookContext,
  WebhookParseResult,
  WebhookVerificationResult,
} from '@framers/agentos';
import { sipEndReason } from '@framers/agentos/io/hearing/livekit';
import { readSipParticipantEvent, verifyLiveKitWebhook, webhookAuthorization } from './webhook.js';

/** The provider's name, under which a `CallManager` finds it (`{ provider: 'custom', name: 'voice-livekit-sip' }`). */
export const LIVEKIT_SIP_PROVIDER_NAME = 'voice-livekit-sip';

/** The package the provider imports for LiveKit's server API. */
export const LIVEKIT_SERVER_SDK = 'livekit-server-sdk';

/** The `SipClient` calls the provider makes (livekit-server-sdk 2.19). */
export interface LiveKitSipClientLike {
  createSipParticipant(sipTrunkId: string, number: string, roomName: string, opts?: Record<string, unknown>): Promise<unknown>;
  transferSipParticipant(roomName: string, participantIdentity: string, transferTo: string, opts?: Record<string, unknown>): Promise<void>;
}

/** The `RoomServiceClient` call the provider makes. */
export interface LiveKitRoomClientLike {
  removeParticipant(room: string, identity: string): Promise<void>;
}

/** What the provider uses of livekit-server-sdk. */
export interface LiveKitServerSdkLike {
  SipClient: new (host: string, apiKey?: string, secret?: string) => LiveKitSipClientLike;
  RoomServiceClient: new (host: string, apiKey?: string, secret?: string) => LiveKitRoomClientLike;
}

/** The provider's settings. The key and secret come from the host's options or environment, never from a file here. */
export interface LiveKitSipProviderOptions {
  /** LiveKit's server URL (`https://<project>.livekit.cloud`, or the host's own server). */
  url: string;
  /** The project's API key. */
  apiKey: string;
  /** The project's API secret: it signs requests and verifies webhooks. Never logged. */
  apiSecret: string;
  /** The outbound trunk an outbound call dials through; without it, `initiateCall` fails. */
  outboundTrunkId?: string;
  /** The room an outbound call is dialled into (default `call-<callId>`). */
  roomName?: (callId: string) => string;
  /** How long an outbound call rings, in seconds: 1 to 80 (default 30). */
  ringingTimeoutSeconds?: number;
  /** The longest an outbound call lasts, in seconds; LiveKit's own limit when unset. */
  maxCallDurationSeconds?: number;
  /** Loads livekit-server-sdk; a dynamic import by default. */
  importer?: (specifier: string) => Promise<unknown>;
  /** Receives what a dial learns of its call: answered, busy, no answer or failed. The pack hands it to its manager. */
  onEvent?: (event: NormalizedCallEvent) => void;
}

/** The input of a transfer, as `ICallControl.transferCall` takes it. */
type TransferInput = Parameters<NonNullable<ICallControl['transferCall']>>[0];

/** An E.164 number. */
const E164 = /^\+[1-9]\d{1,14}$/;

/** A SIP or SIPS URI with no whitespace, quotes or angle brackets. */
const SIP_URI = /^sips?:[^\s<>"]+$/i;

/**
 * The `providerCallId` of a call: its room and the SIP participant's identity, each URI-encoded, joined by `/`.
 *
 * @param room - The room's name.
 * @param identity - The SIP participant's identity.
 */
export function sipCallKey(room: string, identity: string): string {
  return `${encodeURIComponent(room)}/${encodeURIComponent(identity)}`;
}

/** The room and identity a `providerCallId` names, or `undefined` for one this provider did not make. */
export function parseSipCallKey(providerCallId: string): { room: string; identity: string } | undefined {
  const parts = providerCallId.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return undefined;
  try {
    return { room: decodeURIComponent(parts[0]), identity: decodeURIComponent(parts[1]) };
  } catch {
    return undefined;
  }
}

/** The SIP status a failed dial reports (`SipCallError.sipStatusCode`), when it reports one. */
function sipStatus(error: unknown): number | undefined {
  const code = error !== null && typeof error === 'object' ? (error as { sipStatusCode?: unknown }).sipStatusCode : undefined;
  return typeof code === 'number' && Number.isSafeInteger(code) ? code : undefined;
}

/** Whether LiveKit answered that the participant or room is gone. */
function notFound(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  const { code, status } = error as { code?: unknown; status?: unknown };
  return code === 'not_found' || status === 404;
}

/**
 * A LiveKit SIP telephony provider: `IVoiceCallProvider` for a `CallManager`, and `ICallControl` for the phone
 * capabilities of its calls (`reject`, `transfer`).
 */
export class LiveKitSipProvider implements IVoiceCallProvider, ICallControl {
  readonly name = LIVEKIT_SIP_PROVIDER_NAME;

  /**
   * What the provider does to a live call: `reject` (the SIP participant is removed before the call is taken) and
   * `transfer` (a cold SIP REFER). Keys go through the call's LiveKit transport, and a call is answered by the agent
   * joining its room, so neither is a command here.
   */
  get capabilities(): ReadonlySet<CallControlCapability> {
    return new Set<CallControlCapability>(['reject', 'transfer']);
  }

  /** The outbound calls this provider dialled, by `providerCallId`: their own SIP participant's join is not a new call. */
  private readonly dialled = new Set<string>();
  private sdk?: Promise<LiveKitServerSdkLike>;

  /**
   * @param options - LiveKit's URL, the API key and secret, and the outbound settings.
   * @throws {TypeError} When the URL, the key or the secret is missing, or the ringing timeout is out of range.
   */
  constructor(private readonly options: LiveKitSipProviderOptions) {
    if (!options.url || !options.apiKey || !options.apiSecret) throw new TypeError('LiveKit SIP needs the server URL, the API key and the API secret');
    const ringing = options.ringingTimeoutSeconds;
    if (ringing !== undefined && (!Number.isSafeInteger(ringing) || ringing < 1 || ringing > 80)) throw new TypeError('ringingTimeoutSeconds must be a whole number from 1 to 80');
    const longest = options.maxCallDurationSeconds;
    if (longest !== undefined && (!Number.isSafeInteger(longest) || longest < 1)) throw new TypeError('maxCallDurationSeconds must be a positive whole number');
  }

  /**
   * Verifies a LiveKit webhook: its `Authorize` token, signed with the API secret and issued by the API key, and its
   * body's checksum. Fails closed.
   */
  verifyWebhook(ctx: WebhookContext): WebhookVerificationResult {
    const verdict = verifyLiveKitWebhook(ctx.body, webhookAuthorization(ctx.headers), { apiKey: this.options.apiKey, apiSecret: this.options.apiSecret });
    return verdict.valid ? { valid: true } : { valid: false, error: verdict.error };
  }

  /**
   * Reads a LiveKit webhook as the call events of a SIP participant. The signature is checked again first, so a host
   * that parses a webhook without the manager's check still acts on none that does not verify.
   *
   * - `participant_joined` of a SIP participant this provider did not dial: `call-incoming` (inbound), from the
   *   participant's `sip.phoneNumber` to its `sip.trunkPhoneNumber`. The join of a participant it dialled is the dial
   *   under way, reported by the dial's own outcome instead.
   * - `participant_left` (or `participant_connection_aborted`): the call's end by its disconnect reason, through
   *   AgentOS's `sipEndReason`: `call-hangup-user`, `call-no-answer`, `call-busy`, `call-failed`, or `call-completed`
   *   for the agent's hangup or a reason it does not know.
   */
  parseWebhookEvent(ctx: WebhookContext): WebhookParseResult {
    if (!this.verifyWebhook(ctx).valid) return { events: [] };
    const read = readSipParticipantEvent(ctx.body);
    if (!read) return { events: [] };
    const providerCallId = sipCallKey(read.room, read.identity);
    const base = { eventId: read.id ? `${read.id}:${read.event}` : randomUUID(), providerCallId, timestamp: Date.now(), provider: this.name };
    if (read.event === 'participant_joined') {
      if (this.dialled.has(providerCallId)) return { events: [] };
      return { events: [{ ...base, kind: 'call-incoming', direction: 'inbound', from: read.attributes['sip.phoneNumber'] ?? '', to: read.attributes['sip.trunkPhoneNumber'] ?? '' }] };
    }
    this.dialled.delete(providerCallId);
    const { endReason } = sipEndReason(read.disconnectReason);
    switch (endReason) {
      case 'hangup-user':
        return { events: [{ ...base, kind: 'call-hangup-user' }] };
      case 'no-answer':
        return { events: [{ ...base, kind: 'call-no-answer' }] };
      case 'busy':
        return { events: [{ ...base, kind: 'call-busy' }] };
      case 'failed':
        return { events: [{ ...base, kind: 'call-failed', reason: `livekit-disconnect-${read.disconnectReason ?? 'unknown'}` }] };
      default:
        return { events: [{ ...base, kind: 'call-completed' }] };
    }
  }

  /**
   * Dials an outbound call: a SIP participant (identity `sip-<callId>`) in the call's room, through the outbound
   * trunk, waiting until the callee answers (`waitUntilAnswered`). It returns once the dial is sent; the dial's outcome
   * reaches `onEvent` as `call-answered`, or `call-busy` (SIP 486 or 600), `call-no-answer` (408, 480 or 487) or
   * `call-failed` (any other failure, its SIP status in `reason` when LiveKit gives one).
   *
   * @returns The call's `providerCallId`; `success: false` with no request when no outbound trunk is set.
   * @throws When livekit-server-sdk is not installed.
   */
  async initiateCall(input: InitiateCallInput): Promise<InitiateCallResult> {
    const trunk = this.options.outboundTrunkId;
    if (!trunk) return { providerCallId: '', success: false, error: 'LiveKit SIP needs an outbound trunk to dial' };
    const room = (this.options.roomName ?? ((callId: string) => `call-${callId}`))(input.callId);
    const identity = `sip-${input.callId}`;
    const providerCallId = sipCallKey(room, identity);
    const sdk = await this.loadSdk();
    const sip = new sdk.SipClient(this.options.url, this.options.apiKey, this.options.apiSecret);
    this.dialled.add(providerCallId);
    const report = (event: Omit<NormalizedCallEvent, 'eventId' | 'providerCallId' | 'timestamp'>): void => {
      this.options.onEvent?.({ ...event, eventId: randomUUID(), providerCallId, timestamp: Date.now(), provider: this.name } as NormalizedCallEvent);
    };
    // The dial runs on: its answer or its failure is the call's next event.
    void sip
      .createSipParticipant(trunk, input.toNumber, room, {
        participantIdentity: identity,
        ...(input.fromNumber ? { fromNumber: input.fromNumber } : {}),
        waitUntilAnswered: true,
        ringingTimeout: this.options.ringingTimeoutSeconds ?? 30,
        ...(this.options.maxCallDurationSeconds ? { maxCallDuration: this.options.maxCallDurationSeconds } : {}),
      })
      .then(
        () => report({ kind: 'call-answered' }),
        (error: unknown) => {
          this.dialled.delete(providerCallId);
          const status = sipStatus(error);
          if (status === 486 || status === 600) report({ kind: 'call-busy' });
          else if (status === 408 || status === 480 || status === 487) report({ kind: 'call-no-answer' });
          else report({ kind: 'call-failed', reason: status !== undefined ? `sip-${status}` : 'dial-failed' } as Omit<NormalizedCallEvent, 'eventId' | 'providerCallId' | 'timestamp'>);
        },
      );
    return { providerCallId, success: true };
  }

  /**
   * Takes an admitted inbound call as answered. LiveKit connects the caller once the agent's session subscribes to its
   * audio in the room (the participant's `sip.callStatus` turns `active`), which the host starts as it admits the call,
   * and no webhook reports it: the provider reports `call-answered` to `onEvent` on the next turn of the event loop,
   * after the manager's admission step, and sends nothing to LiveKit.
   *
   * @throws {TypeError} For a `providerCallId` this provider did not make.
   */
  async answerCall(input: AnswerCallInput): Promise<void> {
    this.callOf(input.providerCallId);
    const answered: NormalizedCallEvent = { kind: 'call-answered', eventId: randomUUID(), providerCallId: input.providerCallId, timestamp: Date.now(), provider: this.name };
    setImmediate(() => this.options.onEvent?.(answered));
  }

  /**
   * Hangs a call up by removing its SIP participant from the room, which ends the phone call. A participant already
   * gone counts as hung up.
   *
   * @throws {TypeError} For a `providerCallId` this provider did not make. As LiveKit's API does otherwise.
   */
  async hangupCall(input: HangupCallInput): Promise<void> {
    await this.removeParticipant(input.providerCallId);
  }

  /** Refuses an inbound call before it is taken, by removing its SIP participant from the room. */
  async rejectCall(input: RejectCallInput): Promise<void> {
    await this.removeParticipant(input.providerCallId);
  }

  /**
   * Transfers a call cold: LiveKit sends a SIP REFER through the trunk (`transferSipParticipant`), and the caller
   * leaves the room once the transfer succeeds. The trunk must allow transfers. `to` is an E.164 number (sent as
   * `tel:`) or a `sip:` URI; `ringingTimeoutMs` becomes whole seconds; `playDialtone` plays a dial tone to the caller
   * while the destination rings.
   *
   * @throws {TypeError} Before any request, for a warm transfer, another destination, a caller id (a SIP REFER sets
   *   none), a ringing timeout that is not 1 to 600 seconds, or a `providerCallId` this provider did not make.
   */
  async transferCall(input: TransferInput): Promise<void> {
    if (input.mode !== 'cold') throw new TypeError('LiveKit SIP transfers cold only');
    const target = E164.test(input.to) ? `tel:${input.to}` : SIP_URI.test(input.to) ? input.to : undefined;
    if (!target) throw new TypeError('to must be an E.164 number or a sip: URI');
    if (input.callerId !== undefined) throw new TypeError('A LiveKit SIP transfer sets no caller id');
    const seconds = input.ringingTimeoutMs === undefined ? undefined : Math.ceil(input.ringingTimeoutMs / 1000);
    if (seconds !== undefined && (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 600)) throw new TypeError('ringingTimeoutMs must be 1 to 600 seconds');
    const call = this.callOf(input.providerCallId);
    const sdk = await this.loadSdk();
    const sip = new sdk.SipClient(this.options.url, this.options.apiKey, this.options.apiSecret);
    await sip.transferSipParticipant(call.room, call.identity, target, {
      ...(input.playDialtone !== undefined ? { playDialtone: input.playDialtone } : {}),
      ...(seconds !== undefined ? { ringingTimeout: seconds } : {}),
    });
  }

  /** Removes a call's SIP participant; one already gone counts as removed. */
  private async removeParticipant(providerCallId: string): Promise<void> {
    const call = this.callOf(providerCallId);
    const sdk = await this.loadSdk();
    const rooms = new sdk.RoomServiceClient(this.options.url, this.options.apiKey, this.options.apiSecret);
    try {
      await rooms.removeParticipant(call.room, call.identity);
    } catch (error) {
      if (!notFound(error)) throw error;
    }
    this.dialled.delete(providerCallId);
  }

  /** The room and identity of a call this provider made or read. */
  private callOf(providerCallId: string): { room: string; identity: string } {
    const call = typeof providerCallId === 'string' ? parseSipCallKey(providerCallId) : undefined;
    if (!call) throw new TypeError('not a LiveKit SIP call id');
    return call;
  }

  /** livekit-server-sdk, imported once, on the first call that needs it. */
  private loadSdk(): Promise<LiveKitServerSdkLike> {
    this.sdk ??= (this.options.importer ?? ((specifier: string) => import(specifier)))(LIVEKIT_SERVER_SDK).then(
      (loaded) => {
        const sdk = loaded as Partial<LiveKitServerSdkLike>;
        if (typeof sdk.SipClient !== 'function' || typeof sdk.RoomServiceClient !== 'function') throw new Error(`${LIVEKIT_SERVER_SDK} has no SipClient or RoomServiceClient`);
        return sdk as LiveKitServerSdkLike;
      },
      () => {
        throw new Error(`LiveKit SIP needs ${LIVEKIT_SERVER_SDK}: install it beside @framers/agentos-ext-voice-livekit-sip`);
      },
    );
    // A failed import is tried again on the next call.
    this.sdk.catch(() => { this.sdk = undefined; });
    return this.sdk;
  }
}
