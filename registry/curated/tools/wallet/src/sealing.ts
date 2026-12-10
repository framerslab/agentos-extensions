/**
 * @fileoverview How the wallet derives and names the key that seals a wallet's private key, binds the sealed key to
 * its record, reports a key that does not open, and reads the keys releases before 0.3.0 wrote.
 *
 * @module @framers/agentos-ext-wallet/sealing
 */

import { createDecipheriv, createHmac, scryptSync, timingSafeEqual } from 'node:crypto';
import { SealedSecretError, openSecret, sealSecret, type SealingKey } from '@framers/agentos/auth';

const KEY_LEN = 32;
const IV_LEN = 12;
const TAG_LEN = 16;
const SCRYPT_N = 16384;

/** The text a key is fingerprinted over. */
const KEY_ID_LABEL = 'agentos-seal-key-id';

/** What every text sealed by `sealSecret` begins with. A value without it is one an earlier release wrote. */
export const SEALED_PREFIX = 'v1.';

/** The sealed fields of a wallet record. */
export interface SealedWalletKey {
  /** The record's id, which a sealed key is bound to. */
  id: string;
  /** The sealed private key. */
  encryptedKey: string;
  /** The salt the wallet's key is derived with, hex. */
  keyDerivationSalt: string;
}

/**
 * Derives a wallet's 256-bit key from a master secret and the wallet's own salt, with scrypt.
 *
 * @param masterSecret The master secret.
 * @param salt The wallet's salt.
 * @returns The 32-byte key.
 */
export function deriveKey(masterSecret: string, salt: Uint8Array): Buffer {
  return scryptSync(masterSecret, salt, KEY_LEN, { N: SCRYPT_N });
}

/**
 * The id written into each sealed text for `key`: the first 16 hex characters of
 * HMAC-SHA256(key, "agentos-seal-key-id").
 *
 * The id is a fingerprint of the derived key. A wallet's key comes from the master secret and the wallet's own salt,
 * so the same master secret gives every wallet a different id, and deriving the key again from the same secret and
 * salt gives the same id. It is 64 bits of a keyed hash: it does not reveal the key, and it tells nothing about the
 * master secret that a sealed key's own authentication tag does not already tell.
 *
 * @param key The 32-byte key.
 * @returns 16 lowercase hex characters.
 */
export function keyIdOf(key: Uint8Array): string {
  return createHmac('sha256', key).update(KEY_ID_LABEL).digest('hex').slice(0, 16);
}

/**
 * The additional authenticated data of a wallet's sealed key: the record's own identity, as the JSON text of
 * `["wallet", recordId]`. A sealed key opens only in the record it was sealed for.
 *
 * @param recordId The wallet record's id.
 * @returns The context `sealSecret` and `openSecret` bind.
 */
export function walletKeyContext(recordId: string): string {
  return JSON.stringify(['wallet', recordId]);
}

/**
 * Why a wallet's sealed key did not open: `format` for a value that is neither a version 1 sealed text nor a complete
 * value of an earlier release, `key` when no master secret given derives the key the value names, `tampered` when the
 * key, the bytes or the record differ from what was sealed.
 */
export type WalletKeyReason = 'format' | 'key' | 'tampered';

/**
 * A wallet's sealed key did not open, or the store did not keep it. The message names the reason and nothing else: no
 * private key, derived key or master secret.
 */
export class WalletKeyError extends Error {
  /** Why the key did not open. */
  readonly reason: WalletKeyReason;

  /**
   * @param reason Why the key did not open.
   * @param message What happened, when it is more than a key that did not open.
   * @param options The error that came with it, as `cause`.
   */
  constructor(reason: WalletKeyReason, message = `wallet: the wallet's sealed key did not open (${reason})`, options?: ErrorOptions) {
    super(message, options);
    this.name = 'WalletKeyError';
    this.reason = reason;
  }
}

/**
 * The pack's error for whatever a reader threw: `openSecret`'s `SealedSecretError` keeps its reason, and anything else
 * counts as `tampered`.
 *
 * @param err What the reader threw.
 * @returns The error the wallet throws.
 */
export function asWalletKeyError(err: unknown): WalletKeyError {
  if (err instanceof WalletKeyError) return err;
  const reason = err instanceof SealedSecretError ? err.reason : undefined;
  return new WalletKeyError(reason === 'format' || reason === 'key' ? reason : 'tampered');
}

/**
 * Whether two byte strings are the same, compared in constant time for their length.
 *
 * @param a One byte string.
 * @param b The other.
 * @returns True when they hold the same bytes.
 */
export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Seals a wallet's private key under `key` for the record `recordId`, and answers the sealed text only once it has
 * opened again to the same bytes.
 *
 * @param secretKey The private key.
 * @param key The wallet's 32-byte key.
 * @param recordId The wallet record's id.
 * @returns `v1.<keyId>.<base64url(nonce | ciphertext | tag)>`.
 * @throws WalletKeyError when the sealed text does not open again.
 */
export function sealWalletKey(secretKey: Uint8Array, key: Uint8Array, recordId: string): string {
  const id = keyIdOf(key);
  const context = walletKeyContext(recordId);
  const sealed = sealSecret(secretKey, key, id, context);
  let opened: Uint8Array;
  try {
    opened = openSecret(sealed, [{ id, key }], context);
  } catch (err) {
    throw asWalletKeyError(err);
  }
  if (!sameBytes(opened, secretKey)) throw new WalletKeyError('tampered');
  return sealed;
}

/**
 * Opens a private key sealed by a release before 0.3.0: AES-256-GCM under the wallet's key, packed as
 * base64(nonce | tag | ciphertext), with no key id and no additional authenticated data. This only reads; the wallet
 * writes no value in this form.
 *
 * @param packed The stored value.
 * @param key The wallet's 32-byte key.
 * @returns The private key.
 * @throws WalletKeyError `format` when the value is too short to hold a nonce and a tag, `tampered` when it does not
 * authenticate under `key`.
 */
export function openLegacyWalletKey(packed: string, key: Uint8Array): Uint8Array {
  const buf = Buffer.from(packed, 'base64');
  if (buf.length < IV_LEN + TAG_LEN) throw new WalletKeyError('format');
  const iv = buf.subarray(0, IV_LEN);
  const tag = buf.subarray(IV_LEN, IV_LEN + TAG_LEN);
  const ciphertext = buf.subarray(IV_LEN + TAG_LEN);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_LEN });
    decipher.setAuthTag(tag);
    return new Uint8Array(Buffer.concat([decipher.update(ciphertext), decipher.final()]));
  } catch {
    throw new WalletKeyError('tampered');
  }
}

/**
 * Opens a wallet record's sealed private key.
 *
 * A text with the `v1.` prefix is opened by `openSecret` alone, with the key of the first master secret that derives
 * the key the text names, bound to the record's id: when it does not open, that is the error, and the legacy reader is
 * never tried on it. A value without the prefix is one a release before 0.3.0 wrote, and the legacy reader opens it
 * with the first master secret whose key authenticates it.
 *
 * @param record The record's sealed fields.
 * @param masterSecrets The master secrets, the current one first.
 * @returns The private key.
 * @throws WalletKeyError when the key does not open.
 */
export function openWalletKey(record: SealedWalletKey, masterSecrets: readonly string[]): Uint8Array {
  const sealed = record.encryptedKey;
  if (typeof sealed !== 'string' || typeof record.keyDerivationSalt !== 'string') throw new WalletKeyError('format');
  const salt = Buffer.from(record.keyDerivationSalt, 'hex');

  if (sealed.startsWith(SEALED_PREFIX)) {
    const named = sealed.split('.')[1];
    const keys: SealingKey[] = [];
    for (const masterSecret of masterSecrets) {
      const key = deriveKey(masterSecret, salt);
      const id = keyIdOf(key);
      if (id === named) {
        keys.push({ id, key });
        break;
      }
    }
    try {
      return openSecret(sealed, keys, walletKeyContext(record.id));
    } catch (err) {
      throw asWalletKeyError(err);
    }
  }

  for (const masterSecret of masterSecrets) {
    try {
      return openLegacyWalletKey(sealed, deriveKey(masterSecret, salt));
    } catch (err) {
      // A value that does not authenticate under this secret's key may authenticate under the next one's.
      if (!(err instanceof WalletKeyError) || err.reason !== 'tampered') throw err;
    }
  }
  throw new WalletKeyError('tampered');
}
