/**
 * @fileoverview How the vault names its keys, binds a sealed value to its record, reports a value that does not open,
 * and reads the entries releases before 0.2.0 wrote; and how the sealed credential store binds a value to its tenant,
 * account, provider, secret type and row.
 *
 * @module @framers/agentos-ext-credential-vault/sealing
 */

import { createDecipheriv, createHmac } from 'node:crypto';
import { SealedSecretError } from '@framers/agentos/auth';

/** The text a key is fingerprinted over. */
const KEY_ID_LABEL = 'agentos-seal-key-id';

/** What every text sealed by `sealSecret` begins with. A value without it is one an earlier release wrote. */
export const SEALED_PREFIX = 'v1.';

/**
 * The id written into each sealed text for `key`: the first 16 hex characters of
 * HMAC-SHA256(key, "agentos-seal-key-id").
 *
 * The id is a fingerprint of the derived key, so it is the same wherever that key is derived again and differs between
 * keys. It is 64 bits of a keyed hash: it does not reveal the key, and it tells nothing about the passphrase that a
 * sealed value's own authentication tag does not already tell.
 *
 * @param key The 32-byte key.
 * @returns 16 lowercase hex characters.
 */
export function keyIdOf(key: Uint8Array): string {
  return createHmac('sha256', key).update(KEY_ID_LABEL).digest('hex').slice(0, 16);
}

/**
 * The additional authenticated data of a credential's sealed value: the record's own identity, as the JSON text of
 * `["credential-vault", platform, key]`. A sealed value opens only as the record it was sealed for.
 *
 * @param platform The record's platform.
 * @param key The record's key name.
 * @returns The context `sealSecret` and `openSecret` bind.
 */
export function sealContext(platform: string, key: string): string {
  return JSON.stringify(['credential-vault', platform, key]);
}

/** The text that begins the context of every value `SealedCredentialStore` seals. No other sealed value has it. */
const SEALED_CREDENTIAL_LABEL = 'credential-vault.sealed-credential';

/** The five names a value kept by `SealedCredentialStore` is sealed for. */
export interface SealedCredentialBinding {
  /** The tenant the account belongs to. */
  tenant: string;
  /** The account the secret is for. */
  account: string;
  /** The provider the secret is used with. */
  provider: string;
  /** What kind of secret it is, such as `app-password`. */
  secretType: string;
  /** The caller's key for the record the secret belongs to. */
  rowKey: string;
}

/**
 * The additional authenticated data of a value `SealedCredentialStore` seals: the JSON text of
 * `["credential-vault.sealed-credential", tenant, account, provider, secretType, rowKey]`. JSON keeps the boundary
 * between two names where it was written, so no two sets of names give one text, and the label keeps the text apart
 * from the context of every other sealed value. A sealed text opens only under the five names it was sealed for.
 *
 * The store also keeps the sealed text under this text as its storage key, so two secrets that differ in any of the
 * five names never share a row.
 *
 * @param binding The five names.
 * @returns The context `sealSecret` and `openSecret` bind, and the storage key.
 */
export function sealedCredentialContext(binding: SealedCredentialBinding): string {
  return JSON.stringify([SEALED_CREDENTIAL_LABEL, binding.tenant, binding.account, binding.provider, binding.secretType, binding.rowKey]);
}

/**
 * Why a stored credential did not open: `format` for a value that is neither a version 1 sealed text nor a complete
 * entry of an earlier release, or that opened to something other than the access-only grant asked for; `key` when no
 * key held has the id the value names; `tampered` when the key, the bytes or the record differ from what was sealed.
 */
export type CredentialSealReason = 'format' | 'key' | 'tampered';

/**
 * A stored credential did not open. The message names the reason and nothing else: no value, key or passphrase.
 */
export class CredentialSealError extends Error {
  /** Why the value did not open. */
  readonly reason: CredentialSealReason;

  /** @param reason Why the value did not open. */
  constructor(reason: CredentialSealReason) {
    super(`credential-vault: the stored credential did not open (${reason})`);
    this.name = 'CredentialSealError';
    this.reason = reason;
  }
}

/**
 * The pack's error for whatever a reader threw: `openSecret`'s `SealedSecretError` keeps its reason, and anything else
 * counts as `tampered`.
 *
 * @param err What the reader threw.
 * @returns The error the vault throws.
 */
export function asSealError(err: unknown): CredentialSealError {
  if (err instanceof CredentialSealError) return err;
  const reason = err instanceof SealedSecretError ? err.reason : undefined;
  return new CredentialSealError(reason === 'format' || reason === 'key' ? reason : 'tampered');
}

/** The sealed fields of an entry as releases before 0.2.0 wrote it. */
export interface LegacySealedFields {
  /** The ciphertext, hex. */
  encryptedValue: string;
  /** The 96-bit nonce, hex. */
  iv?: string;
  /** The 128-bit authentication tag, hex. */
  authTag?: string;
}

/**
 * Opens an entry written by a release before 0.2.0: AES-256-GCM under the vault's key, the nonce, the tag and the
 * ciphertext as three hex fields, with no key id and no additional authenticated data. This only reads; the vault
 * writes no value in this form.
 *
 * @param entry The entry's sealed fields.
 * @param key The key the vault was constructed with.
 * @returns The credential's value.
 * @throws CredentialSealError `format` when the nonce or the tag is missing or not its full length, `tampered` when
 * the entry does not authenticate under `key`.
 */
export function openLegacyEntry(entry: LegacySealedFields, key: Uint8Array): string {
  if (typeof entry.encryptedValue !== 'string' || typeof entry.iv !== 'string' || typeof entry.authTag !== 'string') {
    throw new CredentialSealError('format');
  }
  const iv = Buffer.from(entry.iv, 'hex');
  const authTag = Buffer.from(entry.authTag, 'hex');
  if (iv.length !== 12 || authTag.length !== 16) throw new CredentialSealError('format');
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    decipher.setAuthTag(authTag);
    return decipher.update(entry.encryptedValue, 'hex', 'utf8') + decipher.final('utf8');
  } catch {
    throw new CredentialSealError('tampered');
  }
}
