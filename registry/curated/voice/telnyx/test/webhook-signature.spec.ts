/**
 * A Telnyx webhook is taken only when Telnyx signed it, and never unchecked because a key is missing. Signed here with a
 * key pair of the test's own, as Telnyx signs: Ed25519 over the timestamp, a pipe and the body.
 */
import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ExtensionContext } from '@framers/agentos';
import { createExtensionPack, type TelnyxVoiceOptions } from '../src/index';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
/** The 32 bytes of the key, as the Telnyx portal shows them. */
const portalKey = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');
const body = JSON.stringify({ data: { id: 'evt-1', event_type: 'call.answered', payload: { call_control_id: 'cc-1' } } });

type Provider = { verifyWebhook(ctx: unknown): { valid: boolean; error?: string } };
const providerWith = (options: Partial<TelnyxVoiceOptions>): Provider =>
  createExtensionPack({ options: { apiKey: 'KEY', connectionId: 'CONN', ...options } } as unknown as ExtensionContext)
    .descriptors.find((one) => one.kind === 'voice-provider')!.payload as Provider;

/** A webhook signed `age` seconds ago; `sent` replaces the body after it was signed. */
function webhook(age = 0, sent = body) {
  const timestamp = String(Math.floor(Date.now() / 1000) - age);
  const signature = sign(null, Buffer.from(`${timestamp}|${body}`), privateKey).toString('base64');
  return { method: 'POST', url: 'https://host.example/telnyx', body: sent, headers: { 'Telnyx-Signature-Ed25519': signature, 'Telnyx-Timestamp': timestamp } };
}

describe('a Telnyx webhook', () => {
  it('is taken when Telnyx signed it, with the key as the portal shows it', () => {
    expect(providerWith({ publicKey: portalKey }).verifyWebhook(webhook())).toEqual({ valid: true });
  });

  it('is refused when its body was changed, it is old, or nobody signed it', () => {
    const provider = providerWith({ publicKey: portalKey });
    expect(provider.verifyWebhook(webhook(0, body.replace('cc-1', 'cc-2'))).valid).toBe(false);
    expect(provider.verifyWebhook(webhook(3600)).valid).toBe(false);
    expect(provider.verifyWebhook({ ...webhook(), headers: {} }).valid).toBe(false);
  });

  it('is refused while no key is set, unless the host opted out of the check', () => {
    expect(providerWith({}).verifyWebhook(webhook()).valid).toBe(false);
    expect(providerWith({ allowUnverifiedWebhooks: true }).verifyWebhook({ ...webhook(), headers: {} })).toEqual({ valid: true });
  });
});
