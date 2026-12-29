/**
 * A Plivo webhook is taken only when Plivo signed it. Signed here as Plivo's V3 scheme does for a form post: HMAC-SHA256
 * over the address, `?`, every field's name and value sorted by name, a dot and the nonce.
 */
import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExtensionContext } from '@framers/agentos';
import { createExtensionPack } from '../src/index';

const TOKEN = 'plivo-token';
const address = 'https://host.example/plivo';
const fields: Record<string, string> = { CallStatus: 'in-progress', CallUUID: 'call-1', From: '15550199', To: '15550100' };

type Provider = { verifyWebhook(ctx: unknown): { valid: boolean; error?: string } };
const provider = (): Provider =>
  createExtensionPack({ options: { authId: 'MA1', authToken: TOKEN, fromNumber: '+15550100' } } as unknown as ExtensionContext)
    .descriptors.find((one) => one.kind === 'voice-provider')!.payload as Provider;

function webhook(sent = fields, token = TOKEN) {
  const nonce = 'nonce-1';
  const signed = `${address}?${Object.keys(fields).sort().map((name) => name + fields[name]).join('')}.${nonce}`;
  const signature = createHmac('sha256', token).update(signed).digest('base64');
  return { method: 'POST', url: address, body: new URLSearchParams(sent).toString(), headers: { 'X-Plivo-Signature-V3': signature, 'X-Plivo-Signature-V3-Nonce': nonce } };
}

afterEach(() => vi.unstubAllEnvs());

describe('a Plivo webhook', () => {
  it('is taken when Plivo signed it', () => {
    expect(provider().verifyWebhook(webhook())).toMatchObject({ valid: true });
  });

  it('is refused when a field was changed, the token is another one, or nobody signed it', () => {
    expect(provider().verifyWebhook(webhook({ ...fields, From: '15550111' })).valid).toBe(false);
    expect(provider().verifyWebhook(webhook(fields, 'guess')).valid).toBe(false);
    expect(provider().verifyWebhook({ ...webhook(), headers: {} }).valid).toBe(false);
  });

  it('is taken unsigned only where PLIVO_SKIP_SIGNATURE says so, and a wrong signature never passes', () => {
    vi.stubEnv('NODE_ENV', 'development');
    expect(provider().verifyWebhook({ ...webhook(), headers: {} }).valid).toBe(false);
    vi.stubEnv('PLIVO_SKIP_SIGNATURE', 'true');
    expect(provider().verifyWebhook({ ...webhook(), headers: {} })).toEqual({ valid: true });
    expect(provider().verifyWebhook(webhook(fields, 'guess')).valid).toBe(false);
  });
});
