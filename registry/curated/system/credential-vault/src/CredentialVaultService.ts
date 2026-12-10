// @ts-nocheck
/**
 * @fileoverview Credential Vault service layer.
 *
 * Provides AES-256-GCM encrypted in-memory credential storage
 * with platform-scoped keys, rotation, and import/export support.
 * Values are sealed with `sealSecret` from `@framers/agentos/auth`: the key's id is written into each sealed text and
 * the record's platform and key are bound as additional authenticated data.
 */

import * as crypto from 'crypto';
import { openSecret, sealSecret, type SealingKey } from '@framers/agentos/auth';
import { SEALED_PREFIX, asSealError, keyIdOf, openLegacyEntry, sealContext } from './sealing.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CredentialEntry {
  platform: string;
  key: string;
  /**
   * The sealed value: `v1.<keyId>.<base64url(nonce | ciphertext | tag)>` as `sealSecret` writes it. On an entry a
   * release before 0.2.0 wrote, the ciphertext as hex, with its nonce and tag in `iv` and `authTag`.
   */
  encryptedValue: string;
  /** The nonce, hex, of an entry a release before 0.2.0 wrote. A sealed text carries its own. */
  iv?: string;
  /** The authentication tag, hex, of an entry a release before 0.2.0 wrote. A sealed text carries its own. */
  authTag?: string;
  createdAt: string;
  updatedAt: string;
  rotatedAt?: string;
}

export interface CredentialInfo {
  platform: string;
  key: string;
  maskedValue: string;
  createdAt: string;
  updatedAt: string;
  rotatedAt?: string;
}

export interface ImportResult {
  imported: number;
  skipped: number;
  errors: string[];
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class CredentialVaultService {
  private store: Map<string, CredentialEntry> = new Map();
  /**
   * The key the vault was constructed with. An entry with no key id (one a release before 0.2.0 wrote) can only have
   * been sealed under it, so it is the legacy reader's key whatever keys a turnover adds.
   */
  private readonly masterKey: Buffer;
  /** The keys that open sealed values, each with its id; the first one seals. */
  private keys: SealingKey[];
  private running = false;

  constructor(passphrase: string) {
    this.masterKey = this.deriveKey(passphrase);
    this.keys = [{ id: keyIdOf(this.masterKey), key: this.masterKey }];
  }

  /** The id of the key that seals new values, as written into each sealed text. */
  get keyId(): string {
    return this.keys[0].id;
  }

  /**
   * Turns the vault's key over. A key is derived from `passphrase` as the constructor derives one (scrypt with a
   * random salt drawn for this key) and seals every later write. The earlier keys are kept, so a value sealed under
   * one of them still opens, and it is sealed under the new key at its next write.
   *
   * @param passphrase The passphrase the new key is derived from: a string with something besides whitespace.
   * @returns The new key's id.
   */
  turnOverKey(passphrase: string): string {
    if (typeof passphrase !== 'string' || passphrase.trim() === '') {
      throw new Error('CredentialVaultService: a passphrase is a string with something besides whitespace');
    }
    let key: Buffer;
    let id: string;
    do {
      // The salt is random, so a key whose id an earlier key already has is derived again: no key is ever dropped.
      key = this.deriveKey(passphrase);
      id = keyIdOf(key);
    } while (this.keys.some((earlier) => earlier.id === id));
    this.keys = [{ id, key }, ...this.keys];
    return id;
  }

  async initialize(): Promise<void> {
    this.running = true;
  }

  async shutdown(): Promise<void> {
    // Clear all credentials from memory on shutdown
    this.store.clear();
    this.running = false;
  }

  get isRunning(): boolean {
    return this.running;
  }

  // ── Set Credential ──

  async setCredential(platform: string, key: string, value: string): Promise<void> {
    this.requireRunning();

    // Sealed, and opened again, before the stored entry is touched: a value that does not seal leaves the entry as
    // it was. The write below replaces the whole entry in one step, an earlier release's three hex fields included.
    const sealed = this.seal(platform, key, value);
    const storeKey = this.buildKey(platform, key);
    const now = new Date().toISOString();

    const existing = this.store.get(storeKey);

    this.store.set(storeKey, {
      platform,
      key,
      encryptedValue: sealed,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      rotatedAt: existing?.rotatedAt,
    });
  }

  // ── Get Credential ──

  async getCredential(platform: string, key: string): Promise<string | null> {
    this.requireRunning();

    const storeKey = this.buildKey(platform, key);
    const entry = this.store.get(storeKey);

    if (!entry) return null;

    // Opened as the record that was asked for, so an entry copied from another record does not open here.
    return this.open(entry, platform, key);
  }

  // ── List Credentials ──

  async listCredentials(platform?: string): Promise<CredentialInfo[]> {
    this.requireRunning();

    const results: CredentialInfo[] = [];

    for (const entry of this.store.values()) {
      if (platform && entry.platform !== platform) continue;

      // Decrypt to get value length for masking, then discard
      const value = this.open(entry, entry.platform, entry.key);
      const maskedValue = this.maskValue(value);

      results.push({
        platform: entry.platform,
        key: entry.key,
        maskedValue,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        rotatedAt: entry.rotatedAt,
      });
    }

    return results.sort((a, b) => {
      const cmp = a.platform.localeCompare(b.platform);
      return cmp !== 0 ? cmp : a.key.localeCompare(b.key);
    });
  }

  // ── Delete Credential ──

  async deleteCredential(platform: string, key: string): Promise<boolean> {
    this.requireRunning();

    const storeKey = this.buildKey(platform, key);
    return this.store.delete(storeKey);
  }

  // ── Import Credentials ──

  async importCredentials(
    data: string,
    format: 'json' | 'csv' = 'json',
  ): Promise<ImportResult> {
    this.requireRunning();

    const result: ImportResult = { imported: 0, skipped: 0, errors: [] };

    if (format === 'json') {
      try {
        const parsed = JSON.parse(data);
        const entries: Array<{ platform: string; key: string; value: string }> = Array.isArray(parsed) ? parsed : [parsed];

        for (const entry of entries) {
          if (!entry.platform || !entry.key || !entry.value) {
            result.errors.push(`Invalid entry: missing platform, key, or value`);
            result.skipped++;
            continue;
          }

          try {
            await this.setCredential(entry.platform, entry.key, entry.value);
            result.imported++;
          } catch (err: any) {
            result.errors.push(`Failed to import ${entry.platform}/${entry.key}: ${err.message}`);
            result.skipped++;
          }
        }
      } catch (err: any) {
        result.errors.push(`Failed to parse JSON: ${err.message}`);
      }
    } else if (format === 'csv') {
      const lines = data.split('\n').filter((l) => l.trim());

      // Skip header row if present
      const startIdx = lines[0]?.toLowerCase().includes('platform') ? 1 : 0;

      for (let i = startIdx; i < lines.length; i++) {
        const parts = this.parseCsvLine(lines[i]);

        if (parts.length < 3) {
          result.errors.push(`Line ${i + 1}: expected at least 3 columns (platform, key, value)`);
          result.skipped++;
          continue;
        }

        const [platform, key, value] = parts;

        try {
          await this.setCredential(platform.trim(), key.trim(), value.trim());
          result.imported++;
        } catch (err: any) {
          result.errors.push(`Line ${i + 1}: ${err.message}`);
          result.skipped++;
        }
      }
    }

    return result;
  }

  // ── Export Credentials ──

  async exportCredentials(platform?: string): Promise<Array<{ platform: string; key: string; value: string }>> {
    this.requireRunning();

    const exported: Array<{ platform: string; key: string; value: string }> = [];

    for (const entry of this.store.values()) {
      if (platform && entry.platform !== platform) continue;

      const value = this.open(entry, entry.platform, entry.key);
      exported.push({ platform: entry.platform, key: entry.key, value });
    }

    return exported.sort((a, b) => {
      const cmp = a.platform.localeCompare(b.platform);
      return cmp !== 0 ? cmp : a.key.localeCompare(b.key);
    });
  }

  // ── Private: Encryption ──

  /**
   * Derives a 256-bit key from the passphrase with scrypt and a salt drawn at random for this key. The salt derives
   * the key once and is not kept, and the key never leaves process memory, so no two vaults share a key, not even two
   * configured with the same passphrase, and a sealed value copied out of one vault does not open in another. Export
   * and import carry plaintext, so nothing depends on the salt.
   */
  private deriveKey(passphrase: string): Buffer {
    const salt = crypto.randomBytes(16);
    return crypto.scryptSync(passphrase, salt, 32);
  }

  /**
   * Seals `value` for the record `platform`/`key` under the current key, and answers the sealed text only once it has
   * opened again to the same bytes.
   */
  private seal(platform: string, key: string, value: string): string {
    if (typeof value !== 'string') throw new TypeError('credential-vault: a credential value is a string');
    const current = this.keys[0];
    const context = sealContext(platform, key);
    const plain = Buffer.from(value, 'utf8');
    const sealed = sealSecret(plain, current.key, current.id, context);
    let opened: Uint8Array;
    try {
      opened = openSecret(sealed, [current], context);
    } catch (err) {
      throw asSealError(err);
    }
    if (!plain.equals(Buffer.from(opened))) throw asSealError(undefined);
    return sealed;
  }

  /**
   * Opens a stored entry as the record `platform`/`key`. A text with the `v1.` prefix is opened by `openSecret` alone:
   * when it does not open, that is the error, and the legacy reader is never tried on it. An entry without the prefix
   * is one a release before 0.2.0 wrote, and the legacy reader opens it.
   *
   * @throws CredentialSealError when the entry does not open.
   */
  private open(entry: CredentialEntry, platform: string, key: string): string {
    const sealed = entry.encryptedValue;
    if (typeof sealed === 'string' && sealed.startsWith(SEALED_PREFIX)) {
      try {
        return Buffer.from(openSecret(sealed, this.keys, sealContext(platform, key))).toString('utf8');
      } catch (err) {
        throw asSealError(err);
      }
    }
    return openLegacyEntry(entry, this.masterKey);
  }

  // ── Private: Helpers ──

  private buildKey(platform: string, key: string): string {
    return `${platform}::${key}`;
  }

  private maskValue(value: string): string {
    if (value.length <= 4) return '****';
    const visibleLen = Math.min(4, Math.floor(value.length * 0.2));
    return value.slice(0, visibleLen) + '*'.repeat(Math.max(4, value.length - visibleLen));
  }

  private parseCsvLine(line: string): string[] {
    const parts: string[] = [];
    let current = '';
    let inQuotes = false;

    for (let i = 0; i < line.length; i++) {
      const char = line[i];

      if (char === '"') {
        if (inQuotes && line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (char === ',' && !inQuotes) {
        parts.push(current);
        current = '';
      } else {
        current += char;
      }
    }

    parts.push(current);
    return parts;
  }

  private requireRunning(): void {
    if (!this.running) throw new Error('CredentialVaultService not initialized');
  }
}
