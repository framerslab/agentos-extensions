// @ts-nocheck
import * as crypto from 'crypto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openSecret } from '@framers/agentos/auth';
import { CredentialVaultService } from '../src/CredentialVaultService';
import { CredentialSealError, createExtensionPack } from '../src/index';

// How the vault seals. Every write goes through sealSecret: the key's id is in the sealed text and the record's
// platform and key are bound as additional authenticated data. An entry a release before 0.2.0 wrote still opens,
// and its next write seals it the same way.

const SEALED = /^v1\.[0-9a-f]{16}\.[A-Za-z0-9_-]+$/;
const PASSPHRASE = 'operator passphrase for the sealing tests';

/** The entry a vault holds for platform/key, as it sits in the vault's memory. */
function storedEntry(service: CredentialVaultService, platform: string, key: string) {
  return service['store'].get(`${platform}::${key}`);
}

/** Puts an entry into the vault's memory under the slot of platform/key. */
function plant(service: CredentialVaultService, platform: string, key: string, entry: any) {
  service['store'].set(`${platform}::${key}`, entry);
}

/**
 * The encrypt of the releases before 0.2.0, kept here as the fixture writer: AES-256-GCM under the vault's key, the
 * nonce, the tag and the ciphertext as three hex fields, with no key id and no additional authenticated data.
 */
function legacyEncrypt(service: CredentialVaultService, plaintext: string) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', service['masterKey'], iv);
  let encrypted = cipher.update(plaintext, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  return { encrypted, iv: iv.toString('hex'), authTag: cipher.getAuthTag().toString('hex') };
}

/** Plants an entry as a release before 0.2.0 stored it. */
function plantLegacy(service: CredentialVaultService, platform: string, key: string, value: string) {
  const { encrypted, iv, authTag } = legacyEncrypt(service, value);
  const at = '2026-01-01T00:00:00.000Z';
  const entry = { platform, key, encryptedValue: encrypted, iv, authTag, createdAt: at, updatedAt: at };
  plant(service, platform, key, entry);
  return entry;
}

/** The same sealed text with one character of its payload changed, well inside the payload so every bit counts. */
function tamper(sealed: string): string {
  const at = sealed.lastIndexOf('.') + 6;
  return sealed.slice(0, at) + (sealed[at] === 'A' ? 'B' : 'A') + sealed.slice(at + 1);
}

/** The vault service behind a pack's tools, and a tool by id. */
function serviceOf(pack: any): CredentialVaultService {
  return toolOf(pack, 'credentialsSet').service;
}
function toolOf(pack: any, id: string): any {
  return pack.descriptors.find((d: any) => d.id === id).payload;
}

describe('sealed credential values', () => {
  let service: CredentialVaultService;

  beforeEach(async () => {
    service = new CredentialVaultService(PASSPHRASE);
    await service.initialize();
  });

  afterEach(async () => {
    await service.shutdown();
  });

  describe('an entry a release before 0.2.0 wrote', () => {
    it('opens through get, list and export, and reading leaves it as it was', async () => {
      const planted = plantLegacy(service, 'github', 'token', 'ghp_legacy_value');

      expect(await service.getCredential('github', 'token')).toBe('ghp_legacy_value');
      expect(await service.exportCredentials()).toEqual([{ platform: 'github', key: 'token', value: 'ghp_legacy_value' }]);
      expect((await service.listCredentials()).map((item) => item.key)).toEqual(['token']);

      expect(storedEntry(service, 'github', 'token')).toEqual(planted);
    });

    it('is sealed as a v1 text at its next write, and keeps its createdAt', async () => {
      const planted = plantLegacy(service, 'github', 'token', 'ghp_legacy_value');

      await service.setCredential('github', 'token', 'ghp_next_value');

      const entry = storedEntry(service, 'github', 'token');
      expect(entry.encryptedValue).toMatch(SEALED);
      expect(entry.iv).toBeUndefined();
      expect(entry.authTag).toBeUndefined();
      expect(entry.createdAt).toBe(planted.createdAt);
      expect(await service.getCredential('github', 'token')).toBe('ghp_next_value');
    });

    it('is sealed as a v1 text when the rotate tool writes it', async () => {
      const pack = createExtensionPack({ options: { passphrase: PASSPHRASE } });
      await pack.onActivate();
      const vault = serviceOf(pack);
      plantLegacy(vault, 'twitter', 'accessToken', 'legacy-access-token');

      const rotated = await toolOf(pack, 'credentialsRotate').execute({ platform: 'twitter', key: 'accessToken', refreshToken: 'next-access-token' });

      expect(rotated.success).toBe(true);
      expect(storedEntry(vault, 'twitter', 'accessToken').encryptedValue).toMatch(SEALED);
      const read = await toolOf(pack, 'credentialsGet').execute({ platform: 'twitter', key: 'accessToken' });
      expect(read).toEqual({ success: true, data: { platform: 'twitter', key: 'accessToken', value: 'next-access-token' } });
      await pack.onDeactivate();
    });

    it('still opens after the key is turned over', async () => {
      plantLegacy(service, 'github', 'token', 'ghp_legacy_value');

      service.turnOverKey('a second passphrase');

      expect(await service.getCredential('github', 'token')).toBe('ghp_legacy_value');
    });

    it('is refused when it does not authenticate or lacks its nonce', async () => {
      const planted = plantLegacy(service, 'github', 'token', 'ghp_legacy_value');
      const first = planted.encryptedValue[0] === '0' ? '1' : '0';
      plant(service, 'github', 'token', { ...planted, encryptedValue: first + planted.encryptedValue.slice(1) });
      await expect(service.getCredential('github', 'token')).rejects.toMatchObject({ name: 'CredentialSealError', reason: 'tampered' });

      const { iv: _iv, ...withoutNonce } = planted;
      plant(service, 'github', 'token', withoutNonce);
      await expect(service.getCredential('github', 'token')).rejects.toMatchObject({ name: 'CredentialSealError', reason: 'format' });
    });
  });

  describe('a value the vault writes', () => {
    it('is a v1 text that names the key id, binds the record, and reads back', async () => {
      await service.setCredential('openai', 'apiKey', 'sk-sealed-value');

      const entry = storedEntry(service, 'openai', 'apiKey');
      expect(entry.encryptedValue).toMatch(SEALED);
      expect(entry.iv).toBeUndefined();
      expect(entry.authTag).toBeUndefined();
      expect(await service.getCredential('openai', 'apiKey')).toBe('sk-sealed-value');

      // The key id is the documented fingerprint of the derived key, and the record is the documented context.
      const key = service['masterKey'];
      const fingerprint = crypto.createHmac('sha256', key).update('agentos-seal-key-id').digest('hex').slice(0, 16);
      expect(service.keyId).toBe(fingerprint);
      expect(entry.encryptedValue.split('.')[1]).toBe(fingerprint);
      const opened = openSecret(entry.encryptedValue, [{ id: fingerprint, key }], JSON.stringify(['credential-vault', 'openai', 'apiKey']));
      expect(Buffer.from(opened).toString('utf8')).toBe('sk-sealed-value');
    });

    it('is refused when tampered, and the legacy reader is never tried on it', async () => {
      await service.setCredential('stripe', 'secretKey', 'sk_live_sealed_value');
      const entry = storedEntry(service, 'stripe', 'secretKey');

      // A nonce and a tag under which the legacy reader would open an empty ciphertext. Read as hex, the v1 text is an
      // empty ciphertext, so a reader that fell back to the legacy path would answer '' here.
      const empty = legacyEncrypt(service, '');
      expect(empty.encrypted).toBe('');
      plant(service, 'stripe', 'secretKey', { ...entry, encryptedValue: tamper(entry.encryptedValue), iv: empty.iv, authTag: empty.authTag });

      const read = service.getCredential('stripe', 'secretKey');
      await expect(read).rejects.toBeInstanceOf(CredentialSealError);
      await expect(read).rejects.toMatchObject({ reason: 'tampered' });
    });

    it('does not open as another record', async () => {
      await service.setCredential('github', 'token', 'ghp_value');
      await service.setCredential('aws', 'token', 'aws_value');
      const github = storedEntry(service, 'github', 'token');

      // The sealed text alone, copied into the other record.
      plant(service, 'aws', 'token', { ...storedEntry(service, 'aws', 'token'), encryptedValue: github.encryptedValue });
      await expect(service.getCredential('aws', 'token')).rejects.toMatchObject({ name: 'CredentialSealError', reason: 'tampered' });
      await expect(service.exportCredentials('aws')).rejects.toMatchObject({ reason: 'tampered' });

      // The whole entry, copied into the other record's slot.
      plant(service, 'aws', 'token', { ...github });
      await expect(service.getCredential('aws', 'token')).rejects.toMatchObject({ name: 'CredentialSealError', reason: 'tampered' });

      expect(await service.getCredential('github', 'token')).toBe('ghp_value');
    });

    it('opens under the first key after a turnover, and its next write is sealed under the second', async () => {
      await service.setCredential('openai', 'apiKey', 'sk-under-the-first-key');
      const firstId = service.keyId;

      const secondId = service.turnOverKey('a second passphrase');

      expect(secondId).toMatch(/^[0-9a-f]{16}$/);
      expect(secondId).not.toBe(firstId);
      expect(service.keyId).toBe(secondId);
      expect(storedEntry(service, 'openai', 'apiKey').encryptedValue.split('.')[1]).toBe(firstId);
      expect(await service.getCredential('openai', 'apiKey')).toBe('sk-under-the-first-key');

      await service.setCredential('github', 'token', 'ghp_under_the_second_key');
      expect(storedEntry(service, 'github', 'token').encryptedValue.split('.')[1]).toBe(secondId);

      await service.setCredential('openai', 'apiKey', 'sk-written-again');
      expect(storedEntry(service, 'openai', 'apiKey').encryptedValue.split('.')[1]).toBe(secondId);
      expect(await service.exportCredentials()).toEqual([
        { platform: 'github', key: 'token', value: 'ghp_under_the_second_key' },
        { platform: 'openai', key: 'apiKey', value: 'sk-written-again' },
      ]);
    });

    it('refuses a passphrase that is empty for a turnover, and keeps sealing under the current key', async () => {
      const before = service.keyId;
      expect(() => service.turnOverKey('   ')).toThrow('passphrase');
      expect(service.keyId).toBe(before);
    });

    it('says which reason kept a value closed: an unknown key id, or a text that is not a sealed text', async () => {
      const other = new CredentialVaultService(PASSPHRASE);
      await other.initialize();
      await other.setCredential('github', 'token', 'ghp_other_vault');
      plant(service, 'github', 'token', { ...storedEntry(other, 'github', 'token') });
      await expect(service.getCredential('github', 'token')).rejects.toMatchObject({ name: 'CredentialSealError', reason: 'key' });

      plant(service, 'github', 'token', { ...storedEntry(other, 'github', 'token'), encryptedValue: 'v1.two-parts-only' });
      await expect(service.getCredential('github', 'token')).rejects.toMatchObject({ name: 'CredentialSealError', reason: 'format' });
      await other.shutdown();
    });
  });

  describe('errors', () => {
    it('reach a tool result with the reason and without the value or the passphrase', async () => {
      const pack = createExtensionPack({ options: { passphrase: PASSPHRASE } });
      await pack.onActivate();
      const vault = serviceOf(pack);
      await vault.setCredential('stripe', 'secretKey', 'sk_live_never_in_an_error');
      const entry = storedEntry(vault, 'stripe', 'secretKey');
      plant(vault, 'stripe', 'secretKey', { ...entry, encryptedValue: tamper(entry.encryptedValue) });

      const read = await toolOf(pack, 'credentialsGet').execute({ platform: 'stripe', key: 'secretKey' });

      expect(read).toEqual({ success: false, error: 'credential-vault: the stored credential did not open (tampered)' });
      const listed = await toolOf(pack, 'credentialsList').execute({});
      expect(listed.success).toBe(false);
      for (const text of [read.error, listed.error]) {
        expect(text).not.toContain('sk_live_never_in_an_error');
        expect(text).not.toContain(PASSPHRASE);
      }
      await pack.onDeactivate();
    });

    it('refuse a value that is not a string without repeating it', async () => {
      const result = await service.importCredentials(JSON.stringify([{ platform: 'github', key: 'token', value: 918273645 }]));

      expect(result.imported).toBe(0);
      expect(result.skipped).toBe(1);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).not.toContain('918273645');
      expect(await service.getCredential('github', 'token')).toBeNull();
    });
  });
});
