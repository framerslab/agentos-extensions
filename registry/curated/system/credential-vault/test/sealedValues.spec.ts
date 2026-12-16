// @ts-nocheck
import * as crypto from 'crypto';
import { inspect } from 'node:util';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { openSecret, sealSecret } from '@framers/agentos/auth';
import { CredentialVaultService } from '../src/CredentialVaultService';
import { ACCESS_GRANT_SECRET_TYPE, CredentialSealError, SealedCredentialStore, createExtensionPack } from '../src/index';
import { keyIdOf } from '../src/sealing';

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

// The durable store. SealedCredentialStore seals a standalone secret (an app password, a bot token, a webhook URL, an
// instance token, an access-only grant) into storage the host supplies, bound to the tenant, the account, the
// provider, the secret type and the row it is kept under. The host holds the keys; storage holds sealed text alone.
// Every tenant, account, provider, value and key below is invented.

const EARLIER_KEY_ID = 'key-2026-01';
const LATER_KEY_ID = 'key-2026-02';

/**
 * A 32-byte key made from an invented label, under the id a host gives it. Called again it is the same key read from
 * configuration again: the same bytes in a new object.
 */
function sealingKey(id: string) {
  return { id, key: crypto.createHash('sha256').update(`synthetic sealing key ${id}`).digest() };
}

/** Storage as a host supplies it: one sealed text per row key. */
function rowStore(rows = new Map<string, string>()) {
  return {
    rows,
    get: async (key: string) => (rows.has(key) ? rows.get(key) : null),
    set: async (key: string, sealed: string) => {
      rows.set(key, sealed);
    },
    delete: async (key: string) => {
      rows.delete(key);
    },
  };
}

/**
 * The storage key a store keeps a secret under: the JSON text of the store's label, its tenant, account and provider,
 * and the secret's type and row key. It is the same text the sealed value is bound to.
 */
function at(scope, secretType: string, rowKey: string): string {
  return JSON.stringify(['credential-vault.sealed-credential', scope.tenant, scope.account, scope.provider, secretType, rowKey]);
}

/** The same rows after a process restart: written out as text and read back, sharing no object with before. */
function afterRestart(storage) {
  return rowStore(new Map(JSON.parse(JSON.stringify([...storage.rows]))));
}

/** Every text form a key's bytes could take. */
function formsOf(key: Uint8Array): string[] {
  const bytes = Buffer.from(key);
  return [bytes.toString('hex'), bytes.toString('base64'), bytes.toString('base64url'), Array.from(bytes).join(','), Array.from(bytes).join(', ')];
}

/** What a call that must be refused threw. */
async function refusalOf(call: Promise<unknown>) {
  try {
    await call;
  } catch (err) {
    return err;
  }
  throw new Error('the call was expected to be refused');
}

/** What a constructor call that must be refused threw. */
function refusedStore(storage, keys, scope) {
  try {
    new SealedCredentialStore(storage, keys, scope);
  } catch (err) {
    return err;
  }
  throw new Error('the constructor was expected to refuse');
}

/** Everything an error could show a log: its text, its stack, its fields at any depth, and its JSON. */
function everythingIn(err): string {
  return [String(err), err?.message, err?.stack, inspect(err, { depth: null, showHidden: true }), JSON.stringify(err), JSON.stringify(err, Object.getOwnPropertyNames(Object(err)))].join('\n');
}

const ALICE = { tenant: 'tenant-north', account: 'alice.example.com', provider: 'example-social' };
const BOB = { tenant: 'tenant-north', account: 'bob.example.com', provider: 'example-social' };

/** One secret of each standalone kind, each for an account of its own. */
const KEPT = [
  { scope: ALICE, secretType: 'app-password', rowKey: 'account-1', value: 'synthetic-app-password-for-alice-ü-🔑' },
  { scope: { tenant: 'tenant-north', account: 'announcer_bot', provider: 'example-chat' }, secretType: 'bot-token', rowKey: 'account-2', value: '1001:synthetic-bot-token-for-the-announcer' },
  { scope: { tenant: 'tenant-south', account: 'releases-channel', provider: 'example-hooks' }, secretType: 'webhook-url', rowKey: 'account-3', value: 'https://hooks.example.com/api/webhooks/1001/synthetic-webhook-secret' },
  { scope: { tenant: 'tenant-south', account: 'carol@social.example.com', provider: 'example-instance' }, secretType: 'instance-token', rowKey: 'account-4', value: 'synthetic-instance-token-for-carol' },
];

describe('a sealed credential store', () => {
  let storage;
  let consoleSpies;
  let warningSpy;

  beforeEach(() => {
    storage = rowStore();
    consoleSpies = ['log', 'info', 'warn', 'error', 'debug', 'trace'].map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
    warningSpy = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
  });

  afterEach(() => {
    const consoleCalls = consoleSpies.flatMap((spy) => spy.mock.calls);
    const warnings = inspect(warningSpy.mock.calls, { depth: null });
    vi.restoreAllMocks();

    // Whatever a test made the store do or refuse, it wrote to no log, and no process warning carries a value or a
    // key. Every value in these tests has "synthetic" or "zq7" in it.
    expect(consoleCalls).toEqual([]);
    expect(warnings).not.toMatch(/synthetic|zq7/);
    for (const form of [...formsOf(sealingKey(EARLIER_KEY_ID).key), ...formsOf(sealingKey(LATER_KEY_ID).key)]) expect(warnings).not.toContain(form);
  });

  it('keeps an app password, a bot token, a webhook URL and an instance token, and opens each after a restart', async () => {
    for (const kept of KEPT) {
      const store = new SealedCredentialStore(storage, { current: sealingKey(EARLIER_KEY_ID) }, kept.scope);
      await store.save({ secretType: kept.secretType, rowKey: kept.rowKey }, kept.value);
    }

    // What reached storage: one sealed text per secret, under a storage key scoped to its account and type, naming
    // the key's id, with no value and no key in it.
    expect([...storage.rows.keys()]).toEqual(KEPT.map((kept) => at(kept.scope, kept.secretType, kept.rowKey)));
    for (const sealed of storage.rows.values()) expect(sealed).toMatch(/^v1\.key-2026-01\.[A-Za-z0-9_-]+$/);
    const written = JSON.stringify([...storage.rows]);
    for (const secret of [...KEPT.map((kept) => kept.value), ...formsOf(sealingKey(EARLIER_KEY_ID).key)]) expect(written).not.toContain(secret);

    // A new process: the rows read back from storage, the key read again, new stores.
    const reopened = afterRestart(storage);
    for (const kept of KEPT) {
      const store = new SealedCredentialStore(reopened, { current: sealingKey(EARLIER_KEY_ID) }, kept.scope);
      expect(await store.open({ secretType: kept.secretType, rowKey: kept.rowKey })).toBe(kept.value);
    }

    // A row nothing was kept under answers null.
    expect(await new SealedCredentialStore(reopened, { current: sealingKey(EARLIER_KEY_ID) }, ALICE).open({ secretType: 'app-password', rowKey: 'account-9' })).toBeNull();
  });

  it('binds the tenant, the account, the provider, the secret type and the row key: a sealed text opens only as the record it was sealed for', async () => {
    const keys = { current: sealingKey(EARLIER_KEY_ID) };
    const name = { secretType: 'app-password', rowKey: 'account-1' };
    await new SealedCredentialStore(storage, keys, ALICE).save(name, 'synthetic-app-password-for-alice');

    // The context is the documented one: the store's label, then the five names in this order. The storage key is
    // the same text.
    const context = JSON.stringify(['credential-vault.sealed-credential', 'tenant-north', 'alice.example.com', 'example-social', 'app-password', 'account-1']);
    expect([...storage.rows.keys()]).toEqual([context]);
    const sealed = storage.rows.get(context);
    expect(Buffer.from(openSecret(sealed, [keys.current], context)).toString('utf8')).toBe('synthetic-app-password-for-alice');

    // The same sealed text, copied to the row a store reads when one name is changed at a time, and asked for there.
    const swapped = {
      tenant: [{ ...ALICE, tenant: 'tenant-south' }, name],
      account: [{ ...ALICE, account: 'bob.example.com' }, name],
      provider: [{ ...ALICE, provider: 'example-chat' }, name],
      secretType: [ALICE, { ...name, secretType: 'bot-token' }],
      rowKey: [ALICE, { ...name, rowKey: 'account-9' }],
    };
    for (const [changed, [scope, asked]] of Object.entries(swapped)) {
      storage.rows.set(at(scope, asked.secretType, asked.rowKey), sealed);
      const err = await refusalOf(new SealedCredentialStore(storage, keys, scope).open(asked));
      expect(err, changed).toBeInstanceOf(CredentialSealError);
      expect(err.reason, changed).toBe('tampered');
      expect(err.message, changed).toBe('credential-vault: the stored credential did not open (tampered)');
      expect(everythingIn(err), changed).not.toContain('synthetic');
    }

    expect(await new SealedCredentialStore(storage, keys, ALICE).open(name)).toBe('synthetic-app-password-for-alice');
  });

  it('does not open a sealed text swapped between two accounts or changed in place, and its error says nothing of a value or a key', async () => {
    const keys = { current: sealingKey(EARLIER_KEY_ID) };
    const alice = new SealedCredentialStore(storage, keys, ALICE);
    const bob = new SealedCredentialStore(storage, keys, BOB);
    const aliceName = { secretType: 'app-password', rowKey: 'account-1' };
    const bobName = { secretType: 'app-password', rowKey: 'account-2' };
    await alice.save(aliceName, 'synthetic-app-password-for-alice');
    await bob.save(bobName, 'synthetic-app-password-for-bob');
    const aliceRow = at(ALICE, 'app-password', 'account-1');
    const bobRow = at(BOB, 'app-password', 'account-2');
    const aliceSealed = storage.rows.get(aliceRow);
    const bobSealed = storage.rows.get(bobRow);

    // Each account's row holds the other's sealed text.
    storage.rows.set(aliceRow, bobSealed);
    storage.rows.set(bobRow, aliceSealed);
    const refusals = [await refusalOf(alice.open(aliceName)), await refusalOf(bob.open(bobName))];

    // Alice's own text again, with one character of its payload changed.
    storage.rows.set(aliceRow, tamper(aliceSealed));
    refusals.push(await refusalOf(alice.open(aliceName)));

    for (const err of refusals) {
      expect(err).toBeInstanceOf(CredentialSealError);
      expect(err.reason).toBe('tampered');
      expect(err.cause).toBeUndefined();
      const shown = everythingIn(err);
      expect(shown).not.toContain('synthetic');
      for (const form of formsOf(keys.current.key)) expect(shown).not.toContain(form);
    }

    // A text that is not a sealed text, and one naming a key the store was not given, say which they are.
    storage.rows.set(aliceRow, 'not a sealed text');
    expect(await refusalOf(alice.open(aliceName))).toMatchObject({ name: 'CredentialSealError', reason: 'format' });
    storage.rows.set(aliceRow, aliceSealed.replace('key-2026-01', 'key-1999-01'));
    expect(await refusalOf(alice.open(aliceName))).toMatchObject({ name: 'CredentialSealError', reason: 'key' });

    // Put back, each opens as its own.
    storage.rows.set(aliceRow, aliceSealed);
    storage.rows.set(bobRow, bobSealed);
    expect(await alice.open(aliceName)).toBe('synthetic-app-password-for-alice');
    expect(await bob.open(bobName)).toBe('synthetic-app-password-for-bob');
  });

  it('keeps an app password and an access-only grant saved under one row key, as the README shows, and opens both after a restart', async () => {
    const keys = { current: sealingKey(EARLIER_KEY_ID) };
    const store = new SealedCredentialStore(storage, keys, ALICE);
    const appPassword = { secretType: 'app-password', rowKey: 'acct-42' };
    const grant = { accessToken: 'synthetic-access-token-for-alice', expiresAt: 1893456000000, metadata: { scope: 'write:posts' } };

    // The README's sequence: the account's row key for the app password, then the same row key for the grant.
    await store.save(appPassword, 'synthetic-app-password-for-alice');
    await store.saveAccessGrant('acct-42', grant);

    // Two rows: neither save replaced the other.
    expect([...storage.rows.keys()]).toEqual([at(ALICE, 'app-password', 'acct-42'), at(ALICE, ACCESS_GRANT_SECRET_TYPE, 'acct-42')]);
    expect(await store.open(appPassword)).toBe('synthetic-app-password-for-alice');
    expect(await store.openAccessGrant('acct-42')).toEqual(grant);

    const reopened = new SealedCredentialStore(afterRestart(storage), { current: sealingKey(EARLIER_KEY_ID) }, ALICE);
    expect(await reopened.open(appPassword)).toBe('synthetic-app-password-for-alice');
    expect(await reopened.openAccessGrant('acct-42')).toEqual(grant);

    // Clearing one leaves the other.
    await store.clear({ secretType: ACCESS_GRANT_SECRET_TYPE, rowKey: 'acct-42' });
    expect(await store.openAccessGrant('acct-42')).toBeNull();
    expect(await store.open(appPassword)).toBe('synthetic-app-password-for-alice');
  });

  it('keeps apart the secrets of two accounts, and two secret types, given one row key', async () => {
    const keys = { current: sealingKey(EARLIER_KEY_ID) };
    const alice = new SealedCredentialStore(storage, keys, ALICE);
    const bob = new SealedCredentialStore(storage, keys, BOB);
    const name = { secretType: 'app-password', rowKey: 'account-1' };
    const botToken = { secretType: 'bot-token', rowKey: 'account-1' };
    await alice.save(name, 'synthetic-app-password-for-alice');
    await bob.save(name, 'synthetic-app-password-for-bob');
    await bob.save(botToken, '1001:synthetic-bot-token-for-bob');

    // Three rows, each opening as its own.
    expect(storage.rows.size).toBe(3);
    expect(await alice.open(name)).toBe('synthetic-app-password-for-alice');
    expect(await bob.open(name)).toBe('synthetic-app-password-for-bob');
    expect(await bob.open(botToken)).toBe('1001:synthetic-bot-token-for-bob');
    expect(await alice.open(botToken)).toBeNull();

    // A clear removes the one secret it names, of its own store's account.
    await alice.clear(name);
    expect(await alice.open(name)).toBeNull();
    expect(await bob.open(name)).toBe('synthetic-app-password-for-bob');
    expect(await bob.open(botToken)).toBe('1001:synthetic-bot-token-for-bob');
  });

  it('copies the key bytes it is given: a caller zeroing its buffers afterwards changes nothing the store seals or opens', async () => {
    const older = { secretType: 'bot-token', rowKey: 'account-1' };
    const name = { secretType: 'bot-token', rowKey: 'account-2' };
    await new SealedCredentialStore(storage, { current: sealingKey(EARLIER_KEY_ID) }, ALICE).save(older, '1001:synthetic-sealed-under-the-earlier-key');

    // The caller's buffers, given at construction and then zeroed, as a caller that wipes what it read would do.
    const current = sealingKey(LATER_KEY_ID);
    const previous = sealingKey(EARLIER_KEY_ID);
    const store = new SealedCredentialStore(storage, { current, previous: [previous] }, ALICE);
    current.key.fill(0);
    previous.key.fill(0);

    // It opens what the earlier key sealed, seals with the current key, and rotates to it.
    expect(await store.open(older)).toBe('1001:synthetic-sealed-under-the-earlier-key');
    await store.save(name, '1002:synthetic-saved-after-the-buffers-were-zeroed');
    expect(await store.rotate(older)).toBe('rotated');

    // A store given the same keys read again opens both, so neither was sealed under zeros.
    const fresh = new SealedCredentialStore(storage, { current: sealingKey(LATER_KEY_ID) }, ALICE);
    expect(await fresh.open(name)).toBe('1002:synthetic-saved-after-the-buffers-were-zeroed');
    expect(await fresh.open(older)).toBe('1001:synthetic-sealed-under-the-earlier-key');
  });

  it('refuses keys that are missing, with an error that has no default to offer, and never seals under a key the environment holds', async () => {
    // Every place a default could come from holds a usable passphrase or key.
    const environment = {
      CREDENTIAL_VAULT_PASSPHRASE: 'zq7 environment passphrase',
      CREDENTIAL_VAULT_KEY: crypto.createHash('sha256').update('zq7 environment key').digest('hex'),
      SEALING_KEY: crypto.createHash('sha256').update('zq7 environment key').digest('base64'),
      AGENTOS_SEALING_KEY: crypto.createHash('sha256').update('zq7 environment key').digest('base64'),
    };
    const saved = Object.fromEntries(Object.keys(environment).map((name) => [name, process.env[name]]));
    Object.assign(process.env, environment);
    try {
      for (const keys of [undefined, null, {}, { current: undefined }, { current: null }, { previous: [sealingKey(EARLIER_KEY_ID)] }]) {
        const err = refusedStore(storage, keys, ALICE);
        expect(err, inspect(keys)).toBeInstanceOf(TypeError);
        expect(err.message, inspect(keys)).toBe('credential-vault: a sealed credential store needs a current sealing key; it has no default');
        expect(everythingIn(err)).not.toMatch(/zq7|synthetic/);
      }

      // Given a key, the store seals under it and under nothing the environment holds.
      const keys = { current: sealingKey(EARLIER_KEY_ID) };
      const name = { secretType: 'app-password', rowKey: 'account-1' };
      await new SealedCredentialStore(storage, keys, ALICE).save(name, 'synthetic-app-password-for-alice');
      const sealed = storage.rows.get(at(ALICE, 'app-password', 'account-1'));
      expect(sealed).toMatch(/^v1\.key-2026-01\./);
      expect(Buffer.from(openSecret(sealed, [keys.current], at(ALICE, 'app-password', 'account-1'))).toString('utf8')).toBe('synthetic-app-password-for-alice');
      const environmentKey = crypto.createHash('sha256').update('zq7 environment key').digest();
      expect(() => openSecret(sealed, [{ id: EARLIER_KEY_ID, key: environmentKey }], at(ALICE, 'app-password', 'account-1'))).toThrow();
      expect(storage.rows.size).toBe(1);
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it('never opens a row sealed under a key derived from an environment passphrase when only an explicit key is given', async () => {
    const passphrase = 'zq7 environment passphrase';
    const saved = process.env.CREDENTIAL_VAULT_PASSPHRASE;
    process.env.CREDENTIAL_VAULT_PASSPHRASE = passphrase;
    try {
      // The key a vault takes from that passphrase when nothing else configures one, and plain derivations of it, each
      // under the id the vault would write into a sealed text.
      const vaultKey = serviceOf(createExtensionPack({}))['keys'][0].key;
      const derived = [
        vaultKey,
        crypto.createHash('sha256').update(passphrase).digest(),
        crypto.scryptSync(passphrase, '', 32),
      ];
      const store = new SealedCredentialStore(storage, { current: sealingKey(EARLIER_KEY_ID) }, ALICE);
      for (const [index, key] of derived.entries()) {
        const name = { secretType: 'app-password', rowKey: `environment-${index}` };
        const context = at(ALICE, name.secretType, name.rowKey);
        const sealed = sealSecret(Buffer.from('synthetic-sealed-under-the-environment', 'utf8'), key, keyIdOf(key), context);
        storage.rows.set(context, sealed);
        const err = await refusalOf(store.open(name));
        expect(err, `derived key ${index}`).toBeInstanceOf(CredentialSealError);
        expect(err.reason, `derived key ${index}`).toBe('key');
        expect(everythingIn(err)).not.toMatch(/zq7|synthetic/);
        expect(storage.rows.get(context)).toBe(sealed); // opening wrote nothing
      }

      // The explicit key opens what it sealed, so the refusals above are about the key alone.
      const own = { secretType: 'app-password', rowKey: 'account-1' };
      await store.save(own, 'synthetic-sealed-under-the-given-key');
      expect(await store.open(own)).toBe('synthetic-sealed-under-the-given-key');
    } finally {
      if (saved === undefined) delete process.env.CREDENTIAL_VAULT_PASSPHRASE;
      else process.env.CREDENTIAL_VAULT_PASSPHRASE = saved;
    }
  });

  it('opens what an earlier key sealed, seals it under the new key on rotate, and then opens it without the earlier key', async () => {
    const name = { secretType: 'bot-token', rowKey: 'account-1' };
    const other = { secretType: 'bot-token', rowKey: 'account-2' };
    const before = new SealedCredentialStore(storage, { current: sealingKey(EARLIER_KEY_ID) }, ALICE);
    await before.save(name, '1001:synthetic-bot-token-one');
    await before.save(other, '1002:synthetic-bot-token-two');

    // The key turns over: the new one seals, the earlier one opens. Reading writes nothing.
    const turned = new SealedCredentialStore(storage, { current: sealingKey(LATER_KEY_ID), previous: [sealingKey(EARLIER_KEY_ID)] }, ALICE);
    const underFirstKey = storage.rows.get(at(ALICE, 'bot-token', 'account-1'));
    expect(await turned.open(name)).toBe('1001:synthetic-bot-token-one');
    expect(storage.rows.get(at(ALICE, 'bot-token', 'account-1'))).toBe(underFirstKey);

    expect(await turned.rotate(name)).toBe('rotated');
    const rotated = storage.rows.get(at(ALICE, 'bot-token', 'account-1'));
    expect(rotated).toMatch(/^v1\.key-2026-02\.[A-Za-z0-9_-]+$/);
    expect(await turned.open(name)).toBe('1001:synthetic-bot-token-one');

    // A row under the current key is left as it is, and so is a row that is not there.
    expect(await turned.rotate(name)).toBe('current');
    expect(storage.rows.get(at(ALICE, 'bot-token', 'account-1'))).toBe(rotated);
    expect(await turned.rotate({ secretType: 'bot-token', rowKey: 'account-7' })).toBe('absent');
    expect(storage.rows.has(at(ALICE, 'bot-token', 'account-7'))).toBe(false);

    // A new value is sealed under the new key.
    await turned.save({ secretType: 'bot-token', rowKey: 'account-3' }, '1003:synthetic-bot-token-three');
    expect(storage.rows.get(at(ALICE, 'bot-token', 'account-3'))).toMatch(/^v1\.key-2026-02\./);

    // A rotated row is bound as it was: copied to another account's row, it does not open there.
    storage.rows.set(at(BOB, 'bot-token', 'account-1'), rotated);
    expect(await refusalOf(new SealedCredentialStore(storage, { current: sealingKey(LATER_KEY_ID) }, BOB).open(name))).toMatchObject({ reason: 'tampered' });
    storage.rows.delete(at(BOB, 'bot-token', 'account-1'));

    // The earlier key is retired. The rotated row opens; the row nobody rotated names a key the store lacks, and
    // stays as it is.
    const retired = new SealedCredentialStore(storage, { current: sealingKey(LATER_KEY_ID) }, ALICE);
    const notRotated = storage.rows.get(at(ALICE, 'bot-token', 'account-2'));
    expect(await retired.open(name)).toBe('1001:synthetic-bot-token-one');
    expect(await refusalOf(retired.open(other))).toMatchObject({ name: 'CredentialSealError', reason: 'key' });
    expect(await refusalOf(retired.rotate(other))).toMatchObject({ name: 'CredentialSealError', reason: 'key' });
    expect(storage.rows.get(at(ALICE, 'bot-token', 'account-2'))).toBe(notRotated);

    // With the earlier key in hand again, that row rotates too, and then opens without it.
    expect(await turned.rotate(other)).toBe('rotated');
    expect(await retired.open(other)).toBe('1002:synthetic-bot-token-two');
  });

  it('clear removes the row from storage, one that does not open included, and leaves every other row', async () => {
    const store = new SealedCredentialStore(storage, { current: sealingKey(EARLIER_KEY_ID) }, ALICE);
    const name = { secretType: 'webhook-url', rowKey: 'account-1' };
    const kept = { secretType: 'webhook-url', rowKey: 'account-2' };
    await store.save(name, 'https://hooks.example.com/api/webhooks/1001/synthetic-webhook-secret');
    await store.save(kept, 'https://hooks.example.com/api/webhooks/1002/another-synthetic-secret');

    await store.clear(name);

    expect(storage.rows.has(at(ALICE, 'webhook-url', 'account-1'))).toBe(false);
    expect(await store.open(name)).toBeNull();
    expect(await store.open(kept)).toBe('https://hooks.example.com/api/webhooks/1002/another-synthetic-secret');

    // A row no key opens is removed all the same, and clearing a row that is not there is no error.
    storage.rows.set(at(ALICE, 'webhook-url', 'account-2'), tamper(storage.rows.get(at(ALICE, 'webhook-url', 'account-2'))));
    expect(await refusalOf(store.open(kept))).toMatchObject({ reason: 'tampered' });
    await store.clear(kept);
    await store.clear(kept);
    expect(storage.rows.size).toBe(0);
  });

  it('keeps an access-only grant with its expiry and metadata across a restart, and leaves a grant with a refresh token to SealedTokenStore', async () => {
    const store = new SealedCredentialStore(storage, { current: sealingKey(EARLIER_KEY_ID) }, ALICE);
    const grant = { accessToken: 'synthetic-access-token', expiresAt: 1893456000000, idToken: 'synthetic-id-token', metadata: { scope: 'write:posts', userId: 'user-1001' } };

    await store.saveAccessGrant('account-1', grant);

    const reopened = new SealedCredentialStore(afterRestart(storage), { current: sealingKey(EARLIER_KEY_ID) }, ALICE);
    const opened = await reopened.openAccessGrant('account-1');
    expect(opened).toEqual({ accessToken: 'synthetic-access-token', expiresAt: 1893456000000, metadata: { scope: 'write:posts', userId: 'user-1001' } });
    expect(opened).not.toHaveProperty('idToken');
    expect(opened).not.toHaveProperty('refreshToken');
    expect(await reopened.openAccessGrant('account-2')).toBeNull();

    // It is one more named secret: kept in a row of its own type, bound to that type, and rotated as any other.
    expect(await reopened.open({ secretType: 'app-password', rowKey: 'account-1' })).toBeNull();
    storage.rows.set(at(ALICE, 'app-password', 'account-1'), storage.rows.get(at(ALICE, ACCESS_GRANT_SECRET_TYPE, 'account-1')));
    expect(await refusalOf(store.open({ secretType: 'app-password', rowKey: 'account-1' }))).toMatchObject({ reason: 'tampered' });
    storage.rows.delete(at(ALICE, 'app-password', 'account-1'));
    expect(await reopened.rotate({ secretType: ACCESS_GRANT_SECRET_TYPE, rowKey: 'account-1' })).toBe('current');

    // A grant with a refresh token belongs to the core's store: nothing is written, and the refusal repeats no token.
    const withRefresh = await refusalOf(store.saveAccessGrant('account-3', { ...grant, refreshToken: 'synthetic-refresh-token' }));
    expect(withRefresh.message).toContain('SealedTokenStore');
    expect(everythingIn(withRefresh)).not.toContain('synthetic');
    expect(storage.rows.has(at(ALICE, ACCESS_GRANT_SECRET_TYPE, 'account-3'))).toBe(false);

    // A sealed text under the grant's type that is not a grant is refused as `format`, without a character of it.
    for (const text of ['zq7-not-a-grant', JSON.stringify({ accessToken: 'zq7-token-without-an-expiry' }), JSON.stringify(['zq7-list'])]) {
      await store.save({ secretType: ACCESS_GRANT_SECRET_TYPE, rowKey: 'account-4' }, text);
      const notAGrant = await refusalOf(store.openAccessGrant('account-4'));
      expect(notAGrant).toBeInstanceOf(CredentialSealError);
      expect(notAGrant.reason).toBe('format');
      expect(everythingIn(notAGrant)).not.toContain('zq7');
    }
  });

  it('refuses a missing name, a value that is not text and a key that is not a key, repeating nothing it was given', async () => {
    const keys = { current: sealingKey(EARLIER_KEY_ID) };
    const secret = 'synthetic-secret-in-the-wrong-place';
    const shortKey = { id: EARLIER_KEY_ID, key: sealingKey(EARLIER_KEY_ID).key.subarray(0, 16) };
    const store = new SealedCredentialStore(storage, keys, ALICE);
    const name = { secretType: 'app-password', rowKey: 'account-1' };

    const refused = {
      // A scope with a name missing, the secret sitting where another name belongs.
      tenant: refusedStore(storage, keys, { tenant: '', account: secret, provider: 'example-social' }),
      account: refusedStore(storage, keys, { tenant: secret, account: '   ', provider: 'example-social' }),
      provider: refusedStore(storage, keys, { tenant: 'tenant-north', account: secret, provider: undefined }),
      // Keys: 16 bytes, an id outside the form, and two keys under one id.
      '32 bytes': refusedStore(storage, { current: shortKey }, ALICE),
      'an id of': refusedStore(storage, { current: { id: `${secret} as an id`, key: sealingKey(EARLIER_KEY_ID).key } }, ALICE),
      'share an id': refusedStore(storage, { current: sealingKey(LATER_KEY_ID), previous: [sealingKey(EARLIER_KEY_ID), { id: LATER_KEY_ID, key: sealingKey(EARLIER_KEY_ID).key }] }, ALICE),
      // A name with a part missing, the secret sitting in the other part or in the value.
      'secret type': await refusalOf(store.save({ secretType: '', rowKey: secret }, secret)),
      'row key': await refusalOf(store.save({ secretType: 'app-password', rowKey: '  ' }, secret)),
      'row key ': await refusalOf(store.open({ secretType: secret })),
      'secret type ': await refusalOf(store.rotate({ rowKey: secret })),
      'row key  ': await refusalOf(store.clear({ secretType: 'app-password', rowKey: '' })),
      named: await refusalOf(store.open(undefined)),
      // clear names the secret as every other call does: a row key alone does not say which secret.
      'named ': await refusalOf(store.clear('account-1')),
      // A value that is not text, is empty, or is not well-formed Unicode.
      string: await refusalOf(store.save(name, 918273645)),
      nonempty: await refusalOf(store.save(name, '')),
      'well-formed': await refusalOf(store.save(name, `${secret}-\ud800`)),
      // A grant without its token, its expiry, or text in its metadata.
      'access token': await refusalOf(store.saveAccessGrant('account-1', { accessToken: '', expiresAt: 1893456000000 })),
      expiresAt: await refusalOf(store.saveAccessGrant('account-1', { accessToken: secret, expiresAt: Number.NaN })),
      metadata: await refusalOf(store.saveAccessGrant('account-1', { accessToken: secret, expiresAt: 1893456000000, metadata: { scope: 918273645 } })),
      // Metadata that is an object but not a plain one. Its entries are not what JSON would keep (a date has none),
      // so sealing it would keep something other than what was given.
      'metadata ': await refusalOf(store.saveAccessGrant('account-1', { accessToken: secret, expiresAt: 1893456000000, metadata: new Date(0) })),
      'metadata  ': await refusalOf(store.saveAccessGrant('account-1', { accessToken: secret, expiresAt: 1893456000000, metadata: new Map([['scope', 'write:posts']]) })),
    };

    for (const [says, err] of Object.entries(refused)) {
      expect(err, says).toBeInstanceOf(TypeError);
      expect(err.message, says).toMatch(/^credential-vault: /);
      expect(err.message, says).toContain(says.trim());
      const shown = everythingIn(err);
      for (const never of [secret, '918273645', ...formsOf(sealingKey(EARLIER_KEY_ID).key), ...formsOf(shortKey.key)]) expect(shown, says).not.toContain(never);
    }

    // Nothing reached storage.
    expect(storage.rows.size).toBe(0);
  });

  it('shows no key when the store itself is printed or serialized', () => {
    const keys = { current: sealingKey(LATER_KEY_ID), previous: [sealingKey(EARLIER_KEY_ID)] };
    const store = new SealedCredentialStore(storage, keys, ALICE);

    const shown = [inspect(store, { depth: null, showHidden: true }), JSON.stringify(store), String(store), JSON.stringify(Object.entries(store))].join('\n');

    expect(JSON.stringify(store)).toBe('{}');
    expect(shown).not.toMatch(/Buffer|Uint8Array/);
    for (const form of [...formsOf(keys.current.key), ...formsOf(keys.previous[0].key)]) expect(shown).not.toContain(form);
  });
});
