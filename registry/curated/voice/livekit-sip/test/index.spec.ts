/**
 * The pack: one `voice-provider` descriptor holding the provider, bound to the host's manager; building it imports no
 * LiveKit SDK; it refuses to build with no LiveKit credentials in its options or the environment, and reads them from
 * the environment variables it names.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallManager } from '@framers/agentos';
import createExtensionPack, { LiveKitSipProvider, LIVEKIT_SIP_PROVIDER_NAME } from '../src/index.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('the LiveKit SIP pack', () => {
  it('holds one voice-provider descriptor bound to the host manager, and imports no LiveKit SDK as it builds', () => {
    const importer = vi.fn(async () => {
      throw new Error('no import expected');
    });
    const manager = new CallManager({ provider: { provider: 'custom', name: LIVEKIT_SIP_PROVIDER_NAME } });
    try {
      const pack = createExtensionPack({ options: { url: 'https://fixture.livekit.example', apiKey: 'APIfixturekey', apiSecret: 'fixture-secret', importer, callManager: manager } } as never);
      expect(pack.name).toBe('@framers/agentos-ext-voice-livekit-sip');
      expect(pack.descriptors.map(({ id, kind }) => [id, kind])).toEqual([['livekitSipVoiceProvider', 'voice-provider']]);
      expect(pack.descriptors[0]!.payload).toBe(pack.provider);
      expect(pack.provider).toBeInstanceOf(LiveKitSipProvider);
      expect(pack.binding.manager).toBe(manager);
      expect(importer).not.toHaveBeenCalled();
    } finally {
      manager.dispose();
    }
  });

  it('refuses to build with no credentials, and reads them from the environment variables it names', async () => {
    vi.stubEnv('LIVEKIT_URL', '');
    vi.stubEnv('LIVEKIT_API_KEY', '');
    vi.stubEnv('LIVEKIT_API_SECRET', '');
    expect(() => createExtensionPack({ options: {} } as never)).toThrow(/LIVEKIT_API_KEY/);

    vi.stubEnv('LIVEKIT_URL', 'https://fixture.livekit.example');
    vi.stubEnv('HOST_LIVEKIT_KEY', 'APIfixturekey');
    vi.stubEnv('HOST_LIVEKIT_SECRET', 'fixture-secret');
    const pack = createExtensionPack({ options: { apiKeyEnv: 'HOST_LIVEKIT_KEY', apiSecretEnv: 'HOST_LIVEKIT_SECRET' } } as never);
    expect(pack.provider.name).toBe(LIVEKIT_SIP_PROVIDER_NAME);
    await pack.onDeactivate?.();
  });
});
