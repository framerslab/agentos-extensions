/**
 * @fileoverview A durable store for an account's standalone secrets: an app password, a bot token, a webhook URL, an
 * instance token, or an OAuth grant its provider issued without a refresh token. Each value is sealed with
 * `sealSecret` of `@framers/agentos/auth` and kept as sealed text in storage the caller supplies, so it is there
 * after a restart. The caller holds the keys; storage is handed a row key and a sealed text and nothing else.
 *
 * A sealed text is bound to its tenant, account, provider, secret type and row key, so one moved to another record
 * does not open. OAuth grants that have a refresh token stay with `SealedTokenStore` of `@framers/agentos/auth`.
 *
 * @module @framers/agentos-ext-credential-vault/SealedCredentialStore
 */

import { types } from 'node:util';
import { openSecret, sealSecret, type OAuthTokenSet, type SealedBytesStore, type SealingKey, type SealingKeys } from '@framers/agentos/auth';
import { CredentialSealError, SEALED_PREFIX, asSealError, sealedCredentialContext } from './sealing.js';

/** Whose secrets a store keeps: one account of one provider, in one tenant. Each name is a nonempty string. */
export interface SealedCredentialScope {
  /** The tenant the account belongs to, such as a workspace or a site. */
  tenant: string;
  /** The account the secrets are for, as the caller identifies it. */
  account: string;
  /** The provider the secrets are used with. */
  provider: string;
}

/** Which of the account's secrets a call is about. Each name is a nonempty string. */
export interface SealedCredentialName {
  /** What kind of secret it is, such as `app-password`, `bot-token`, `webhook-url` or `instance-token`. */
  secretType: string;
  /**
   * The key of the row, in the caller's storage, the sealed text is kept under. It names one row of that storage
   * whichever store writes it, so each secret has a row key of its own.
   */
  rowKey: string;
}

/**
 * What `rotate` did: `rotated` when it sealed the row's value under the current key, `current` when the row was
 * under the current key and stayed as it was, `absent` when nothing is kept under the row key.
 */
export type SealedCredentialRotation = 'rotated' | 'current' | 'absent';

/** An OAuth grant whose provider issued no refresh token, as the store keeps it. */
export interface AccessOnlyGrant {
  /** The access token. */
  accessToken: string;
  /** When the access token expires, in Unix epoch milliseconds. */
  expiresAt: number;
  /** What the provider answered beside the token, such as the granted scope. */
  metadata?: Record<string, string>;
}

/** The secret type `saveAccessGrant` seals a grant under. `rotate` takes it to rotate a grant's row. */
export const ACCESS_GRANT_SECRET_TYPE = 'oauth-access-grant';

/** The form of a key id `sealSecret` accepts. */
const KEY_ID = /^[A-Za-z0-9_-]{1,32}$/;

/**
 * `value` when it is a string with something besides whitespace.
 *
 * @throws TypeError naming `what`, never the value: a secret passed in a name's place is not repeated.
 */
function nonempty(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError(`credential-vault: a sealed credential needs a nonempty ${what}`);
  return value;
}

/**
 * A key with the id form and the 32 bytes `sealSecret` asks for.
 *
 * @throws TypeError naming `which` key by its place, never its id or its bytes.
 */
function checkedKey(key: unknown, which: string): SealingKey {
  const candidate = key as Partial<SealingKey> | null | undefined;
  if (candidate === null || typeof candidate !== 'object' || typeof candidate.id !== 'string' || !KEY_ID.test(candidate.id)) {
    throw new TypeError(`credential-vault: ${which} needs an id of 1 to 32 letters, digits, - or _`);
  }
  if (!types.isUint8Array(candidate.key) || candidate.key.length !== 32) throw new TypeError(`credential-vault: ${which} must be 32 bytes`);
  return { id: candidate.id, key: candidate.key };
}

/**
 * The bytes of a value to seal.
 *
 * @throws TypeError when the value is not a nonempty string of well-formed Unicode. The message does not repeat it.
 */
function plainOf(value: unknown): Buffer {
  if (typeof value !== 'string' || value === '') throw new TypeError('credential-vault: a sealed credential value is a nonempty string');
  const plain = Buffer.from(value, 'utf8');
  // An unpaired surrogate has no UTF-8 form, so the text that opened would differ from the text given.
  if (plain.toString('utf8') !== value) throw new TypeError('credential-vault: a sealed credential value is well-formed Unicode text');
  return plain;
}

/**
 * A grant's metadata as a record of strings: undefined when there is none, null when it is anything else.
 *
 * Only a plain object counts: one whose prototype is `Object.prototype`, of any realm, or null. A date, a map or a
 * class instance is refused, since its entries are not what was given (a date has none) and sealing them would keep
 * something else.
 */
function metadataOf(metadata: unknown): Record<string, string> | undefined | null {
  if (metadata === undefined) return undefined;
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const prototype: unknown = Object.getPrototypeOf(metadata);
  if (prototype !== null && Object.getPrototypeOf(prototype) !== null) return null;
  const entries = Object.entries(metadata as Record<string, unknown>);
  if (entries.some(([, value]) => typeof value !== 'string')) return null;
  return Object.fromEntries(entries) as Record<string, string>;
}

/**
 * The grant a sealed text opened to.
 *
 * @throws CredentialSealError `format` when the text is not a grant. A JSON parser's own message quotes the text it
 * read, so it is never passed on.
 */
function grantOf(text: string): AccessOnlyGrant {
  let kept: unknown;
  try {
    kept = JSON.parse(text);
  } catch {
    throw new CredentialSealError('format');
  }
  if (kept === null || typeof kept !== 'object' || Array.isArray(kept)) throw new CredentialSealError('format');
  const { accessToken, expiresAt, metadata } = kept as Record<string, unknown>;
  const record = metadataOf(metadata);
  if (typeof accessToken !== 'string' || accessToken === '' || typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || record === null) {
    throw new CredentialSealError('format');
  }
  return record === undefined ? { accessToken, expiresAt } : { accessToken, expiresAt, metadata: record };
}

/**
 * Keeps one account's standalone secrets as sealed text in storage the caller supplies.
 *
 * Each value is sealed with AES-256-GCM under the current key and bound to five names: the store's tenant, account
 * and provider, and the call's secret type and row key. A sealed text asked for under any other name, copied to
 * another row or changed in place does not open. The keys are given to the constructor and are never written to
 * storage, which receives a row key and a sealed text alone; a sealed text names its key by id.
 *
 * A value that does not open throws {@link CredentialSealError} with its reason. No error the store throws carries a
 * value, a key or a name it was given, and the store writes to no log. Its fields are private to the class, so
 * printing or serializing a store shows no key.
 *
 * A row key is the address of one row in the storage, and the store passes it on as it is. Two stores given the same
 * storage and the same row key share that row: the later `save` replaces the earlier text, either `clear` removes
 * it, and the store whose text was replaced is refused as `tampered`, never answered with the other's secret. So
 * each secret has a row key of its own, such as the primary key of the account's row.
 *
 * `rotate` reads a row and then writes it. A caller that may write the same row at the same time (another `save`,
 * another process) runs both inside whatever serializes writes to that row, such as a transaction that locks it.
 */
export class SealedCredentialStore {
  readonly #values: SealedBytesStore;
  /** The key every save and every rotation seals with. */
  readonly #current: SealingKey;
  /** The current key and every previous one: the keys a kept value may open under. */
  readonly #openers: readonly SealingKey[];
  readonly #scope: SealedCredentialScope;

  /**
   * @param values Where the sealed texts live, by row key: a column of the caller's database, for example.
   * @param keys The current key, which seals, and any previous ones, which only open. Each is 32 bytes under an id
   * of 1 to 32 letters, digits, `-` or `_`, and no two share an id. The caller keeps them apart from `values`.
   * @param scope The tenant, account and provider every value of this store is bound to. They are bound as given, so
   * they stay the same for as long as the values are kept.
   * @throws TypeError when the storage, a key or a name is missing or malformed. The message says which, and repeats
   * nothing it was given.
   */
  constructor(values: SealedBytesStore, keys: SealingKeys, scope: SealedCredentialScope) {
    if (typeof values?.get !== 'function' || typeof values.set !== 'function' || typeof values.delete !== 'function') {
      throw new TypeError('credential-vault: a sealed credential store needs storage with get, set and delete');
    }
    if (keys === null || typeof keys !== 'object') throw new TypeError('credential-vault: the sealing keys are the current key and any previous ones');
    const current = checkedKey(keys.current, 'the current sealing key');
    const previous: readonly unknown[] = keys.previous ?? [];
    if (!Array.isArray(previous)) throw new TypeError('credential-vault: the previous sealing keys are a list');
    const openers = [current, ...previous.map((key, at) => checkedKey(key, `previous sealing key ${at + 1}`))];
    // openSecret takes the first key with the id a sealed text names, so a second key under that id would never open.
    if (new Set(openers.map((key) => key.id)).size !== openers.length) throw new TypeError('credential-vault: two sealing keys share an id');
    if (scope === null || typeof scope !== 'object') throw new TypeError('credential-vault: a sealed credential store is for a tenant, an account and a provider');
    this.#values = values;
    this.#current = current;
    this.#openers = openers;
    this.#scope = {
      tenant: nonempty(scope.tenant, 'tenant'),
      account: nonempty(scope.account, 'account'),
      provider: nonempty(scope.provider, 'provider'),
    };
  }

  /**
   * Seals `value` under the current key, bound to this store's tenant, account and provider and to `name`, and keeps
   * the sealed text under `name.rowKey`, replacing what was there. Storage is written only after the sealed text has
   * opened again to the same bytes.
   *
   * @param name The secret type and the row key.
   * @param value The secret: a nonempty string.
   * @throws TypeError when a name is missing or the value is not a nonempty string of well-formed Unicode.
   */
  async save(name: SealedCredentialName, value: string): Promise<void> {
    const { rowKey, context } = this.#bound(name);
    await this.#values.set(rowKey, this.#seal(plainOf(value), context));
  }

  /**
   * The value kept under `name.rowKey`, opened as this store's tenant, account and provider and as `name`; null when
   * nothing is kept there. Reading writes nothing: a value an earlier key sealed stays under that key until `rotate`
   * or the next `save`.
   *
   * @param name The secret type and the row key.
   * @returns The secret, or null.
   * @throws CredentialSealError `tampered` when the sealed text was sealed for other names or its bytes changed,
   * `key` when it names a key the store was not given, `format` when what is kept is not a sealed text.
   */
  async open(name: SealedCredentialName): Promise<string | null> {
    const { rowKey, context } = this.#bound(name);
    const sealed = await this.#kept(rowKey);
    return sealed === null ? null : Buffer.from(this.#opened(sealed, context)).toString('utf8');
  }

  /**
   * Seals the value kept under `name.rowKey` under the current key, with the same binding. A row that is under the
   * current key, or that is not there, is left as it is. Once every row has been rotated, the earlier key can be left
   * out of the keys the store is given.
   *
   * @param name The secret type and the row key.
   * @returns `rotated`, `current` or `absent`.
   * @throws CredentialSealError when the kept value does not open, as `open` does; the row then stays as it was.
   */
  async rotate(name: SealedCredentialName): Promise<SealedCredentialRotation> {
    const { rowKey, context } = this.#bound(name);
    const sealed = await this.#kept(rowKey);
    if (sealed === null) return 'absent';
    const plain = this.#opened(sealed, context);
    // It opened under the key it names, so a text that names the current key is sealed under the current key.
    if (sealed.startsWith(`${SEALED_PREFIX}${this.#current.id}.`)) return 'current';
    await this.#values.set(rowKey, this.#seal(plain, context));
    return 'rotated';
  }

  /**
   * Removes what is kept under `rowKey` from storage, whether or not it opens. Clearing a row that is not there is no
   * error.
   *
   * @param rowKey The row key.
   * @throws TypeError when the row key is missing.
   */
  async clear(rowKey: string): Promise<void> {
    await this.#values.delete(nonempty(rowKey, 'row key'));
  }

  /**
   * Keeps an OAuth grant whose provider issued no refresh token: its access token, its expiry and its metadata,
   * sealed as one value of the type {@link ACCESS_GRANT_SECRET_TYPE} under `rowKey`. An id token is not kept.
   *
   * A grant with a refresh token is refused: `SealedTokenStore` of `@framers/agentos/auth` keeps those, and a flow
   * refreshes them. That store keeps no access token, so a grant without a refresh token would not outlast the
   * process there.
   *
   * @param rowKey The row key.
   * @param grant The grant, as a flow answered it.
   * @throws TypeError when the grant has a refresh token, lacks its access token or a finite `expiresAt`, or has
   * metadata that is not a plain object of strings. The message repeats no token.
   */
  async saveAccessGrant(rowKey: string, grant: OAuthTokenSet): Promise<void> {
    const bound = this.#bound({ secretType: ACCESS_GRANT_SECRET_TYPE, rowKey });
    if (grant === null || typeof grant !== 'object') throw new TypeError('credential-vault: an access-only grant is an object with its access token and expiry');
    if (grant.refreshToken !== undefined && grant.refreshToken !== null && grant.refreshToken !== '') {
      throw new TypeError('credential-vault: a grant with a refresh token is kept by SealedTokenStore of @framers/agentos/auth');
    }
    if (typeof grant.accessToken !== 'string' || grant.accessToken === '') throw new TypeError('credential-vault: an access-only grant needs a nonempty access token');
    if (typeof grant.expiresAt !== 'number' || !Number.isFinite(grant.expiresAt)) {
      throw new TypeError('credential-vault: an access-only grant needs expiresAt, a time in epoch milliseconds');
    }
    const metadata = metadataOf(grant.metadata);
    if (metadata === null) throw new TypeError('credential-vault: the metadata of an access-only grant is a plain object of strings');
    const kept: AccessOnlyGrant = { accessToken: grant.accessToken, expiresAt: grant.expiresAt, ...(metadata === undefined ? {} : { metadata }) };
    await this.#values.set(bound.rowKey, this.#seal(plainOf(JSON.stringify(kept)), bound.context));
  }

  /**
   * The access-only grant kept under `rowKey`; null when nothing is kept there.
   *
   * @param rowKey The row key.
   * @returns The access token, its expiry and its metadata, or null.
   * @throws CredentialSealError as `open` does, and `format` when what opened is not a grant.
   */
  async openAccessGrant(rowKey: string): Promise<AccessOnlyGrant | null> {
    const { rowKey: row, context } = this.#bound({ secretType: ACCESS_GRANT_SECRET_TYPE, rowKey });
    const sealed = await this.#kept(row);
    return sealed === null ? null : grantOf(Buffer.from(this.#opened(sealed, context)).toString('utf8'));
  }

  /** The row key of `name` and the context its value is bound to, each name read once and checked. */
  #bound(name: SealedCredentialName): { rowKey: string; context: string } {
    if (name === null || typeof name !== 'object') throw new TypeError('credential-vault: a sealed credential is named by its secret type and row key');
    const secretType = nonempty(name.secretType, 'secret type');
    const rowKey = nonempty(name.rowKey, 'row key');
    return { rowKey, context: sealedCredentialContext({ ...this.#scope, secretType, rowKey }) };
  }

  /** The sealed text storage holds under `rowKey`, or null when it holds none. */
  async #kept(rowKey: string): Promise<string | null> {
    const sealed: unknown = await this.#values.get(rowKey);
    if (sealed === null || sealed === undefined) return null;
    if (typeof sealed !== 'string') throw new CredentialSealError('format');
    return sealed;
  }

  /** The bytes `sealed` opens to under any key the store holds, bound to `context`. */
  #opened(sealed: string, context: string): Uint8Array {
    try {
      return openSecret(sealed, this.#openers, context);
    } catch (err) {
      throw asSealError(err);
    }
  }

  /** `plain` sealed under the current key and bound to `context`, answered once it has opened again to the same bytes. */
  #seal(plain: Uint8Array, context: string): string {
    let sealed: string;
    try {
      sealed = sealSecret(plain, this.#current.key, this.#current.id, context);
    } catch {
      // Whatever the cipher said is not passed on: this message is the whole error.
      throw new Error('credential-vault: the credential could not be sealed');
    }
    let opened: Uint8Array;
    try {
      opened = openSecret(sealed, [this.#current], context);
    } catch (err) {
      throw asSealError(err);
    }
    if (Buffer.compare(plain, opened) !== 0) throw asSealError(undefined);
    return sealed;
  }
}
