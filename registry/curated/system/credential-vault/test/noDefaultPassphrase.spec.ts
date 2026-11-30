// @ts-nocheck
import { describe, it, expect, vi, afterEach } from 'vitest';

// Pins the removal of the public default passphrase on its own. The random salt alone already
// stops two vaults from sharing a key, so the key-derivation tests would still pass if the pack
// went back to a fixed passphrase; this file records the passphrase each pack builds its vault
// with and checks it directly.

const { passphrases } = vi.hoisted(() => ({ passphrases: [] as string[] }));

vi.mock('../src/CredentialVaultService', async (importOriginal) => {
  const actual: any = await importOriginal();
  class RecordingVault extends actual.CredentialVaultService {
    constructor(passphrase: string) {
      super(passphrase);
      passphrases.push(passphrase);
    }
  }
  return { ...actual, CredentialVaultService: RecordingVault };
});

import { createExtensionPack } from '../src/index';

const OLD_PUBLIC_DEFAULT = 'agentos-default-vault-passphrase';
const savedEnv = process.env.CREDENTIAL_VAULT_PASSPHRASE;

afterEach(() => {
  passphrases.length = 0;
  if (savedEnv === undefined) delete process.env.CREDENTIAL_VAULT_PASSPHRASE;
  else process.env.CREDENTIAL_VAULT_PASSPHRASE = savedEnv;
});

describe('no public default passphrase', () => {
  it('builds an unconfigured vault from a random passphrase, a different one each time', () => {
    delete process.env.CREDENTIAL_VAULT_PASSPHRASE;
    createExtensionPack({ logger: { warn: vi.fn() } });
    createExtensionPack({ options: { passphrase: '   ' }, logger: { warn: vi.fn() } });

    expect(passphrases).toHaveLength(2);
    for (const passphrase of passphrases) {
      expect(passphrase).not.toBe(OLD_PUBLIC_DEFAULT);
      expect(passphrase.length).toBeGreaterThanOrEqual(32);
    }
    expect(passphrases[0]).not.toBe(passphrases[1]);
  });

  it('builds a configured vault from the configured passphrase', () => {
    delete process.env.CREDENTIAL_VAULT_PASSPHRASE;
    createExtensionPack({ options: { passphrase: 'configured passphrase' }, logger: { warn: vi.fn() } });
    process.env.CREDENTIAL_VAULT_PASSPHRASE = 'environment passphrase';
    createExtensionPack({ logger: { warn: vi.fn() } });

    expect(passphrases).toEqual(['configured passphrase', 'environment passphrase']);
  });
});
