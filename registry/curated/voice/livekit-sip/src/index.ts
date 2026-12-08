/**
 * @fileoverview The LiveKit SIP telephony pack for AgentOS: a voice call provider for phone calls carried by LiveKit
 * SIP, registered under the extension kind `voice-provider`. A `CallManager` hydrated from the extension manager, or
 * the pack's own binding, finds it by the name `voice-livekit-sip`. Importing the pack imports no LiveKit SDK: the
 * provider imports livekit-server-sdk on its first call.
 *
 * @module @framers/agentos-ext-voice-livekit-sip
 */

import { CallManager, type ExtensionContext, type ExtensionPack } from '@framers/agentos';
import { bindVoiceProvider, type VoiceProviderBinding } from '@framers/agentos/io/channels/telephony/CallManager';
import { LiveKitSipProvider, LIVEKIT_SIP_PROVIDER_NAME, type LiveKitSipProviderOptions } from './LiveKitSipProvider.js';

/** The pack's options; each secret comes from the options or the environment variable it names. */
export interface LiveKitSipPackOptions {
  /** LiveKit's server URL; `LIVEKIT_URL` when unset. */
  url?: string;
  /** The project's API key; read from the variable `apiKeyEnv` names (`LIVEKIT_API_KEY`) when unset. */
  apiKey?: string;
  /** The project's API secret; read from the variable `apiSecretEnv` names (`LIVEKIT_API_SECRET`) when unset. */
  apiSecret?: string;
  /** The variable holding the API key. */
  apiKeyEnv?: string;
  /** The variable holding the API secret. */
  apiSecretEnv?: string;
  /** The outbound trunk an outbound call dials through; `LIVEKIT_SIP_OUTBOUND_TRUNK_ID` when unset. */
  outboundTrunkId?: string;
  /** The room an outbound call is dialled into (default `call-<callId>`). */
  roomName?: (callId: string) => string;
  /** How long an outbound call rings, in seconds: 1 to 80 (default 30). */
  ringingTimeoutSeconds?: number;
  /** The longest an outbound call lasts, in seconds. */
  maxCallDurationSeconds?: number;
  /** Loads livekit-server-sdk; a dynamic import by default. */
  importer?: (specifier: string) => Promise<unknown>;
  /** The host's own manager; without one the pack makes one, which it disposes when the pack is deactivated. */
  callManager?: CallManager;
  /** The descriptor's priority (default 50). */
  priority?: number;
}

/** The pack, with the binding of its provider to a manager. */
export interface LiveKitSipPack extends ExtensionPack {
  /** The provider's manager binding: the manager the provider's dial outcomes reach. */
  readonly binding: VoiceProviderBinding;
  /** The provider. */
  readonly provider: LiveKitSipProvider;
}

/** An option's value, or the named environment variable's. */
function setting(value: string | undefined, envName: string): string {
  return value || process.env[envName] || '';
}

/**
 * Builds the pack: a `voice-provider` descriptor holding a {@link LiveKitSipProvider}, bound to the host's manager or
 * to one of its own. A dial's outcome reaches that manager as the call's event.
 *
 * @throws {Error} When LiveKit's URL, API key or API secret is set nowhere.
 */
export function createExtensionPack(context: ExtensionContext): LiveKitSipPack {
  const options = (context.options ?? {}) as LiveKitSipPackOptions;
  const url = setting(options.url, 'LIVEKIT_URL');
  const apiKey = setting(options.apiKey, options.apiKeyEnv ?? 'LIVEKIT_API_KEY');
  const apiSecret = setting(options.apiSecret, options.apiSecretEnv ?? 'LIVEKIT_API_SECRET');
  if (!url || !apiKey || !apiSecret) {
    throw new Error('LiveKit SIP needs the server URL, the API key and the API secret: set them in the options or in LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET');
  }
  const outboundTrunkId = setting(options.outboundTrunkId, 'LIVEKIT_SIP_OUTBOUND_TRUNK_ID') || undefined;
  let binding: VoiceProviderBinding | undefined;
  const providerOptions: LiveKitSipProviderOptions = {
    url,
    apiKey,
    apiSecret,
    ...(outboundTrunkId ? { outboundTrunkId } : {}),
    ...(options.roomName ? { roomName: options.roomName } : {}),
    ...(options.ringingTimeoutSeconds !== undefined ? { ringingTimeoutSeconds: options.ringingTimeoutSeconds } : {}),
    ...(options.maxCallDurationSeconds !== undefined ? { maxCallDurationSeconds: options.maxCallDurationSeconds } : {}),
    ...(options.importer ? { importer: options.importer } : {}),
    // A dial's answer or failure is the call's event in the bound manager.
    onEvent: (event) => binding?.manager.processNormalizedEvent(event),
  };
  const provider = new LiveKitSipProvider(providerOptions);
  const owned = options.callManager ? undefined : new CallManager({ provider: { provider: 'custom', name: LIVEKIT_SIP_PROVIDER_NAME } });
  binding = bindVoiceProvider(provider, options.callManager ?? owned!);
  const priority = options.priority ?? 50;
  return {
    binding,
    provider,
    name: '@framers/agentos-ext-voice-livekit-sip',
    descriptors: [{ id: 'livekitSipVoiceProvider', kind: 'voice-provider', priority, payload: provider }],
    onDeactivate: async () => {
      owned?.dispose();
    },
  };
}

export { LiveKitSipProvider, LIVEKIT_SIP_PROVIDER_NAME, LIVEKIT_SERVER_SDK, sipCallKey, parseSipCallKey } from './LiveKitSipProvider.js';
export type { LiveKitSipProviderOptions, LiveKitServerSdkLike, LiveKitSipClientLike, LiveKitRoomClientLike } from './LiveKitSipProvider.js';
export {
  verifyLiveKitWebhook,
  readSipParticipantEvent,
  webhookAuthorization,
  LIVEKIT_WEBHOOK_HEADER,
  LIVEKIT_WEBHOOK_CLOCK_TOLERANCE_SECONDS,
} from './webhook.js';
export type { LiveKitWebhookKeys, LiveKitWebhookVerdict, LiveKitSipParticipantEvent } from './webhook.js';
export default createExtensionPack;
