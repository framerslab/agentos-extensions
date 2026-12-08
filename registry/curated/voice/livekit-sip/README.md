# @framers/agentos-ext-voice-livekit-sip

A telephony provider for AgentOS whose phone calls are carried by [LiveKit SIP](https://docs.livekit.io/sip/): the phone side of each call is a SIP participant in a LiveKit room, and the agent talks to it through AgentOS's LiveKit transport. The pack registers the provider under the extension kind `voice-provider`, named `voice-livekit-sip`, for a `CallManager`.

```bash
npm install @framers/agentos-ext-voice-livekit-sip livekit-server-sdk
```

`livekit-server-sdk` is an optional peer: the provider imports it on its first call, never when the pack is imported, and a call made without it fails with an error naming the package.

## Setting it up

```typescript
import { CallManager } from '@framers/agentos';
import createExtensionPack from '@framers/agentos-ext-voice-livekit-sip';

const manager = new CallManager({ provider: { provider: 'custom', name: 'voice-livekit-sip' }, inboundPolicy: 'allowlist', allowedNumbers: ['+15550100123'] });
const pack = createExtensionPack({ options: { callManager: manager, outboundTrunkId: 'ST_xxxx' } });
// Serve LiveKit's webhooks to the manager: the body exactly as received, and the request's headers.
app.post('/livekit/webhook', express.raw({ type: '*/*' }), (req, res) => {
  manager.processWebhook('voice-livekit-sip', { method: 'POST', url: req.originalUrl, headers: req.headers, body: req.body.toString('utf8') });
  res.sendStatus(200);
});
```

| Option | Default | What it sets |
|---|---|---|
| `url` | `LIVEKIT_URL` | LiveKit's server URL |
| `apiKey`, `apiSecret` | the variables `apiKeyEnv` and `apiSecretEnv` name, `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` | The project's API key and secret: they sign the provider's requests and verify LiveKit's webhooks. The pack refuses to build without the URL, the key and the secret |
| `outboundTrunkId` | `LIVEKIT_SIP_OUTBOUND_TRUNK_ID` | The [outbound trunk](https://docs.livekit.io/telephony/making-calls/outbound-trunk/) an outbound call dials through; without one, `initiateCall` fails with no request |
| `roomName(callId)` | `call-<callId>` | The room an outbound call is dialled into |
| `ringingTimeoutSeconds` | `30` | How long an outbound call rings, 1 to 80 seconds |
| `maxCallDurationSeconds` | LiveKit's own limit | The longest an outbound call lasts |
| `callManager` | a manager of its own, disposed when the pack is deactivated | The manager the provider is bound to, which hears each dial's outcome |
| `importer` | a dynamic import | How the provider loads `livekit-server-sdk` |

A call's `providerCallId` names its room and the SIP participant's identity, each URI-encoded and joined by `/` (`sipCallKey(room, identity)`; `parseSipCallKey` reads it back).

## Calls

- **Outbound.** `initiateCall` creates a SIP participant (identity `sip-<callId>`) in the call's room through the outbound trunk, with `waitUntilAnswered`, and returns once the dial is sent. LiveKit reports an answer only in the room (the participant's `sip.callStatus` becomes `active`), so the provider reports the dial's own outcome to the manager: `call-answered`, or `call-busy` (SIP 486 or 600), `call-no-answer` (408, 480 or 487) or `call-failed`, with the SIP status in `reason` when LiveKit gives one.
- **Inbound.** An [inbound trunk and a dispatch rule](https://docs.livekit.io/telephony/accepting-calls/dispatch-rule/) put the caller in a room. Its signed `participant_joined` webhook becomes `call-incoming` from the participant's `sip.phoneNumber` to its `sip.trunkPhoneNumber`, which the manager admits under its inbound policy; a refused caller is removed from the room (`rejectCall`). LiveKit connects an admitted caller once the agent's session subscribes to it in the room, and no webhook says so: the provider's `answerCall`, which the manager calls after admitting the call, reports the call answered to the manager and sends nothing to LiveKit. AgentOS's `admitSipParticipant` applies the same policy in the room.
- **The end.** A SIP participant's signed `participant_left` (or `participant_connection_aborted`) ends its call by its disconnect reason, through AgentOS's `sipEndReason`: the caller's hangup, no answer, busy, a failure, or a completed call when the agent's side removed it.
- **Hang up and reject** remove the SIP participant from the room, which ends the phone call; one already gone counts as removed.
- **Transfer** is cold: LiveKit sends a SIP REFER through the trunk ([cold transfer](https://docs.livekit.io/telephony/features/transfers/cold/)), and the caller leaves the room once it succeeds. The trunk must allow transfers. `to` is an E.164 number (sent as `tel:`) or a `sip:` URI; `ringingTimeoutMs` is rounded up to whole seconds, 1 to 600; a caller id is refused, since a REFER sets none.

The provider's `capabilities` are `reject` and `transfer`. Keys are sent and heard through the call's LiveKit transport, and a call is answered by the agent joining its room, so neither is a provider command.

## Webhooks

LiveKit signs each webhook with a token in its `Authorize` header: HMAC-signed with the API secret, issued by the API key, with an expiry and a `sha256` claim holding the base64 SHA-256 of the body. `verifyWebhook` checks all of it synchronously with `node:crypto`, with ten seconds of clock tolerance, and gives the verdict `livekit-server-sdk`'s `WebhookReceiver.receive` gives (the pack's tests compare the two on each case). `parseWebhookEvent` checks the signature again before it reads anything, so a webhook parsed without the manager's check still changes nothing when it does not verify. Pass the body exactly as received: a parsed and re-serialized body no longer matches its checksum.

The webhook bodies, the callers' numbers and SIP headers are content: the pack logs none of them.
