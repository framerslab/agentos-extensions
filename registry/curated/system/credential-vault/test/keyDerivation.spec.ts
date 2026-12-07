// @ts-nocheck
import * as crypto from 'crypto';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { openSecret } from '@framers/agentos/auth';
import { CredentialVaultService } from '../src/CredentialVaultService';
import { createExtensionPack } from '../src/index';

// Two vaults must never share a key: not two vaults configured with the same passphrase,
// and not two vaults started with no passphrase at all. A vault's ciphertext copied into
// another vault has to fail to decrypt there.

const PUBLIC_DEFAULT_PASSPHRASE = 'agentos-default-vault-passphrase';
const OLD_FIXED_SALT = 'agentos-credential-vault-salt';

/** The entry a vault holds for platform/key, as it sits in the vault's memory. */
function storedEntry(service: CredentialVaultService, platform: string, key: string) {
  return service['store'].get(`${platform}::${key}`);
}

/** Puts another vault's stored entry into this vault, as an attacker holding the ciphertext would. */
function plant(service: CredentialVaultService, entry: any) {
  service['store'].set(`${entry.platform}::${entry.key}`, { ...entry });
}

/** The vault service behind a pack's tools. */
function serviceOf(pack: any): CredentialVaultService {
  return pack.descriptors.find((d: any) => d.id === 'credentialsSet').payload.service;
}

/**
 * Opens a stored entry with a key of the caller's choosing, as someone holding the sealed text and a candidate key
 * would: the key is offered under the id the text names, with the record's own context.
 */
function decryptWith(key: Buffer, entry: any): string {
  const keyId = entry.encryptedValue.split('.')[1];
  const context = JSON.stringify(['credential-vault', entry.platform, entry.key]);
  return Buffer.from(openSecret(entry.encryptedValue, [{ id: keyId, key }], context)).toString('utf8');
}

const savedEnv = process.env.CREDENTIAL_VAULT_PASSPHRASE;

afterEach(() => {
  if (savedEnv === undefined) delete process.env.CREDENTIAL_VAULT_PASSPHRASE;
  else process.env.CREDENTIAL_VAULT_PASSPHRASE = savedEnv;
});

describe('key derivation', () => {
  it('two vaults configured with the same passphrase cannot decrypt each other', async () => {
    const a = new CredentialVaultService('shared operator passphrase');
    const b = new CredentialVaultService('shared operator passphrase');
    await a.initialize();
    await b.initialize();

    await a.setCredential('github', 'token', 'ghp_regression_value');
    plant(b, storedEntry(a, 'github', 'token'));

    await expect(b.getCredential('github', 'token')).rejects.toThrow();
    expect(await a.getCredential('github', 'token')).toBe('ghp_regression_value');
  });

  it('does not derive the key with the old fixed salt', async () => {
    const a = new CredentialVaultService('operator passphrase');
    await a.initialize();
    await a.setCredential('aws', 'secretAccessKey', 'aws_regression_value');

    const fixedSaltKey = crypto.scryptSync('operator passphrase', OLD_FIXED_SALT, 32);
    expect(() => decryptWith(fixedSaltKey, storedEntry(a, 'aws', 'secretAccessKey'))).toThrow();
    // The vault's own key opens the same entry the same way, so the refusal above is the key's.
    expect(decryptWith(a['masterKey'], storedEntry(a, 'aws', 'secretAccessKey'))).toBe('aws_regression_value');
  });

  it('a vault with no passphrase cannot be decrypted with the old public default passphrase', async () => {
    delete process.env.CREDENTIAL_VAULT_PASSPHRASE;
    const pack = createExtensionPack({ options: {}, secrets: {}, logger: { warn: vi.fn() } });
    await pack.onActivate();
    const deployment = serviceOf(pack);
    await deployment.setCredential('github', 'token', 'ghp_regression_value');
    const entry = storedEntry(deployment, 'github', 'token');

    const attacker = new CredentialVaultService(PUBLIC_DEFAULT_PASSPHRASE);
    await attacker.initialize();
    plant(attacker, entry);
    await expect(attacker.getCredential('github', 'token')).rejects.toThrow();

    const publicKey = crypto.scryptSync(PUBLIC_DEFAULT_PASSPHRASE, OLD_FIXED_SALT, 32);
    expect(() => decryptWith(publicKey, entry)).toThrow();

    expect(await deployment.getCredential('github', 'token')).toBe('ghp_regression_value');
    await pack.onDeactivate();
  });

  it('two vaults started with no passphrase cannot decrypt each other', async () => {
    delete process.env.CREDENTIAL_VAULT_PASSPHRASE;
    const packA = createExtensionPack({ options: {}, secrets: {}, logger: { warn: vi.fn() } });
    const packB = createExtensionPack({ options: {}, secrets: {}, logger: { warn: vi.fn() } });
    await packA.onActivate();
    await packB.onActivate();

    await serviceOf(packA).setCredential('aws', 'secretAccessKey', 'aws_regression_value');
    plant(serviceOf(packB), storedEntry(serviceOf(packA), 'aws', 'secretAccessKey'));

    await expect(serviceOf(packB).getCredential('aws', 'secretAccessKey')).rejects.toThrow();
    await packA.onDeactivate();
    await packB.onDeactivate();
  });

  it('warns once through the host logger when no passphrase is configured', () => {
    delete process.env.CREDENTIAL_VAULT_PASSPHRASE;
    const warn = vi.fn();
    createExtensionPack({ options: {}, secrets: {}, logger: { warn } });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('CREDENTIAL_VAULT_PASSPHRASE');
  });

  it('treats an empty passphrase as not configured', () => {
    delete process.env.CREDENTIAL_VAULT_PASSPHRASE;
    const warn = vi.fn();
    createExtensionPack({ options: { passphrase: '' }, logger: { warn } });

    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('calls a host getSecret with its receiver', () => {
    delete process.env.CREDENTIAL_VAULT_PASSPHRASE;
    const warn = vi.fn();
    const host = {
      store: new Map([['credential-vault.passphrase', 'host passphrase']]),
      getSecret(id: string) {
        return this.store.get(id);
      },
      logger: { warn },
    };

    expect(() => createExtensionPack(host)).not.toThrow();
    expect(warn).not.toHaveBeenCalled();
  });

  it('treats a host getSecret that throws as no passphrase configured', () => {
    delete process.env.CREDENTIAL_VAULT_PASSPHRASE;
    const warn = vi.fn();
    const pack = createExtensionPack({
      getSecret: () => {
        throw new Error('unknown secret id');
      },
      logger: { warn },
    });

    expect(pack.name).toBe('@framers/agentos-ext-credential-vault');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('does not warn when a passphrase is configured', () => {
    delete process.env.CREDENTIAL_VAULT_PASSPHRASE;
    const warn = vi.fn();
    createExtensionPack({ options: { passphrase: 'configured passphrase' }, logger: { warn } });
    createExtensionPack({ secrets: { 'credential-vault.passphrase': 'configured passphrase' }, logger: { warn } });
    createExtensionPack({ getSecret: (id: string) => (id === 'credential-vault.passphrase' ? 'configured' : undefined), logger: { warn } });
    process.env.CREDENTIAL_VAULT_PASSPHRASE = 'configured passphrase';
    createExtensionPack({ logger: { warn } });

    expect(warn).not.toHaveBeenCalled();
  });
});
