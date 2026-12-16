# Credential vault

This pack gives an agent tools to store, retrieve, list, rotate, and import credentials scoped by platform and key. It seals each value with `sealSecret` from `@framers/agentos/auth` (`AES-256-GCM`) and keeps credentials in memory.

It also exports [`SealedCredentialStore`](#sealed-credential-store), a class a server calls to keep an account's standalone secrets as sealed text in storage the server supplies, so they are there after a restart.

## Installation

```bash
npm install @framers/agentos-ext-credential-vault
```

Peer dependency: `@framers/agentos` with range `>=0.13.40`, the first release whose `@framers/agentos/auth` exports `sealSecret` and `openSecret`. The pack needs Node.js 22.12 or later: it is a CommonJS package and loads the core, an ES module, with `require`.

## Usage

```ts
import { AgentOS } from '@framers/agentos';

const agentos = await AgentOS.create({
  extensionManifest: {
    packs: [
      {
        package: '@framers/agentos-ext-credential-vault',
        options: {
          passphrase: process.env.CREDENTIAL_VAULT_PASSPHRASE,
        },
      },
    ],
  },
});
```

## Configuration

| Option | Secret id | Environment variable | Required | Default |
| --- | --- | --- | --- | --- |
| `passphrase` | `credential-vault.passphrase` | `CREDENTIAL_VAULT_PASSPHRASE` | No | None: a random passphrase for the process, with a warning |
| `secrets` | None | None | No | Context `secrets`, then `{}` |

Passphrase resolution checks `options.passphrase`, the selected secrets map's `credential-vault.passphrase`, the host's `getSecret('credential-vault.passphrase')`, and `CREDENTIAL_VAULT_PASSPHRASE`, in that order. `options.secrets` takes precedence over context `secrets`; the maps are not merged. An empty or whitespace-only value counts as not configured, and so does a `getSecret` call that throws or returns a promise (the lookup is synchronous).

There is no default passphrase. With none configured, the vault uses a random passphrase made for the process and warns once. The warning goes through the host's `logger.warn` when the context carries one; otherwise, or when that `warn` throws, it is a Node.js process warning with the code `AGENTOS_CREDENTIAL_VAULT_NO_PASSPHRASE`, once per process. The key is random per vault either way (see Notes), and the vault keeps credentials in memory only.

## Tools

| Tool | What it does |
| --- | --- |
| `credentialsSet` | Stores an encrypted credential scoped by platform and key. |
| `credentialsGet` | Retrieves a decrypted credential by platform and key. |
| `credentialsList` | Lists credentials with masked values, optionally filtered by platform. |
| `credentialsRotate` | Replaces an existing credential's value and returns a rotation timestamp. |
| `credentialsImport` | Imports credentials from JSON or CSV data into the encrypted vault. |

### `credentialsSet`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `platform` | `string` | Yes | Platform or service name (e.g., "twitter", "openai", "github") |
| `key` | `string` | Yes | Credential key (e.g., `apiKey`, `accessToken`, `password`) |
| `value` | `string` | Yes | Credential value to encrypt and store |

### `credentialsGet`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `platform` | `string` | Yes | Platform or service name (e.g., "twitter", "openai") |
| `key` | `string` | Yes | Credential key (e.g., `apiKey`, `accessToken`) |

### `credentialsList`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `platform` | `string` | No | Optional platform filter to list credentials for a specific service |

### `credentialsRotate`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `platform` | `string` | Yes | Platform or service name |
| `key` | `string` | Yes | Credential key to rotate |
| `refreshToken` | `string` | Yes | New credential value or refresh token |

### `credentialsImport`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `data` | `string` | Yes | Credential data as JSON array (e.g., `[{"platform":"x","key":"apiKey","value":"sk-..."}]`) or CSV (`platform,key,value` per line) |
| `format` | `string`, enum: `json`, `csv` | No | Data format (default: `json`) |

## Sealed values

Every write (`credentialsSet`, `credentialsRotate`, `credentialsImport` and `CredentialVaultService.setCredential`) seals the value with [`sealSecret`](https://github.com/framerslab/agentos/blob/master/docs/features/OAUTH_AUTH.md#sealed-secrets) and stores the sealed text `v1.<keyId>.<base64url(nonce | ciphertext | tag)>`: AES-256-GCM under the vault's 32-byte key, with a random 96-bit nonce for each seal. The sealed text replaces the stored entry only after it has opened again to the same bytes.

| Part | What it is |
| --- | --- |
| Key | 32 bytes from `scryptSync` over the passphrase and a random 16-byte salt drawn for the key (see Notes). |
| Key id | The first 16 hex characters of HMAC-SHA256(key, `agentos-seal-key-id`): a fingerprint of the derived key. The pack computes it; it is not configurable. It does not reveal the key or the passphrase. |
| Context | The record's identity, as the JSON text of `["credential-vault", platform, key]`, bound as additional authenticated data. A sealed value copied to another platform or key does not open there. |

`CredentialVaultService.turnOverKey(passphrase)` turns the key over: it derives a new key, seals every later write under it and returns its id, which `keyId` then reports. The earlier keys stay in the vault, so a value sealed under one of them still opens, and its next write seals it under the new key.

A stored value that does not open throws `CredentialSealError`, exported by the pack, whose `reason` is one of:

| Reason | When |
| --- | --- |
| `format` | The value is not a version 1 sealed text, or an entry in the earlier form lacks its nonce or tag. |
| `key` | The vault holds no key with the id the sealed text names. |
| `tampered` | The key, the bytes or the record differ from what was sealed. |

The tools return it as `success: false` with the message `credential-vault: the stored credential did not open (<reason>)`. The message carries no value, key or passphrase, and a value that is not a string is refused with a message that does not repeat it.

### Entries in the form releases before 0.2.0 wrote

Releases before 0.2.0 stored a value as three hex fields, `encryptedValue`, `iv` and `authTag`: AES-256-GCM under the vault's key, with no key id and no additional authenticated data. An entry in that form still opens. An `encryptedValue` without the `v1.` prefix goes to a reader kept for it (`openLegacyEntry` in `src/sealing.ts`), which uses the key the vault was constructed with; reading leaves the entry as it is, and its next write replaces the whole entry with a sealed text. A value with the `v1.` prefix is opened by `openSecret` alone: when it does not open, that is the error, and the earlier reader is never tried on it.

The vault keeps entries in memory, so an entry in the earlier form is in a vault only when a host placed it there. Such an entry is not bound to its record until it is written again.

## Sealed credential store

`SealedCredentialStore` keeps one account's standalone secrets in storage you supply: an app password, a bot token, a webhook URL, an instance token, or an OAuth grant whose provider issued no refresh token. The sealed text lives in your storage, so the secret is there after a restart. The vault above keeps its entries in memory and loses them when the process ends.

The store is a class a server calls with its own keys. The pack registers no tool for it, and the vault's tools do not read it, so no secret passes through a tool's arguments.

It is built from the `SealedBytesStore` and `SealingKeys` types and the `sealSecret` and `openSecret` functions of `@framers/agentos/auth`, which every core release in the pack's peer range exports. An OAuth grant that has a refresh token stays with the core's `SealedTokenStore`.

```ts
import type { SealedBytesStore, SealingKeys } from '@framers/agentos/auth';
import { SealedCredentialStore } from '@framers/agentos-ext-credential-vault';

// Where the sealed texts live: one text per storage key. A Map here; a table keyed by text in a server.
const rows = new Map<string, string>();
const values: SealedBytesStore = {
  get: async (key) => rows.get(key) ?? null,
  set: async (key, sealed) => {
    rows.set(key, sealed);
  },
  delete: async (key) => {
    rows.delete(key);
  },
};

// The keys come from the server's own configuration, never from the storage above. Each is 32 bytes, and the store
// keeps its own copy of the bytes.
declare function readKey(id: string): Uint8Array;
const keys: SealingKeys = { current: { id: 'key-2026-01', key: readKey('key-2026-01') } };

// One store per account.
const scope = { tenant: 'tenant-north', account: 'alice.example.com', provider: 'example-social' };
const store = new SealedCredentialStore(values, keys, scope);

// The row key is your key for the account's record, such as its primary key.
declare const appPassword: string;
await store.save({ secretType: 'app-password', rowKey: 'account-1' }, appPassword);

// In any later process, with the same storage, keys and names:
const opened = await store.open({ secretType: 'app-password', rowKey: 'account-1' }); // the app password, or null
```

### Methods

`new SealedCredentialStore(values, keys, scope)` takes the storage, the keys and the account: `scope` is `{ tenant, account, provider }`. A `name` below is `{ secretType, rowKey }`. Every name is a nonempty string that you choose and keep the same for as long as the value is kept.

The row key is your key for the record the secret belongs to, such as the primary key of the account's row. The store does not pass it to your storage on its own: each secret is kept under a storage key made of all five names, the JSON text of `["credential-vault.sealed-credential", tenant, account, provider, secretType, rowKey]`. So one row key can carry an app password and an access-only grant, or the secrets of two accounts, and each is a row of its own that opens as itself. Your storage's keys are text of any length; a column for them is a text column, not a short fixed one.

| Method | What it does | Answers |
| --- | --- | --- |
| `save(name, value)` | Seals `value`, a nonempty string, under the current key and writes the sealed text under the storage key of `name`, replacing what was there. Storage is written only after the sealed text has opened again to the same bytes. | Nothing |
| `open(name)` | Opens what is kept under the storage key of `name`. Reading writes nothing. | The value, or `null` when nothing is kept |
| `rotate(name)` | Seals the kept value under the current key, with the same binding. | `'rotated'`, `'current'` when the row was under the current key and stayed as it was, or `'absent'` |
| `clear(name)` | Deletes the secret `name` names from storage, whether or not it opens. Every other secret stays. Clearing a secret that is not there is no error. | Nothing |
| `saveAccessGrant(rowKey, grant)` | Keeps an OAuth grant that has no refresh token: its `accessToken`, `expiresAt` and `metadata`, as the secret type `oauth-access-grant`. | Nothing |
| `openAccessGrant(rowKey)` | Opens such a grant. | `{ accessToken, expiresAt, metadata }`, or `null` |

### What a sealed text is bound to

Each value is sealed with AES-256-GCM and a random 96-bit nonce, and bound to five names as additional authenticated data: the JSON text of `["credential-vault.sealed-credential", tenant, account, provider, secretType, rowKey]`, the same text as its storage key. The sealed text opens only when all five match. Copied into the row of another tenant, account, provider, secret type or row key, swapped with another row's text or changed in place, it does not open, and the call throws `CredentialSealError` with the reason `tampered`.

### Keys stay outside storage

The constructor takes the keys: `current` seals, and every key in `previous` only opens. The store keeps its own copy of each key's bytes, so zeroing or reusing your buffer afterwards changes nothing it seals or opens. A store given no current key (`undefined`, `{}` or `{ current: undefined }`) is refused with a `TypeError` that says it needs a current sealing key and has no default. The store hands your storage a storage key and a sealed text and nothing else. A sealed text names its key by id, `v1.<keyId>.<base64url(nonce | ciphertext | tag)>`, so keep the keys somewhere other than the storage, such as the server's secret configuration. The store has no default key, reads no environment variable and derives no key from a passphrase. Its fields are private to the class, so printing or serializing a store shows no key.

A key is 32 bytes under an id of 1 to 32 letters, digits, `-` or `_`. No two keys share an id.

### Rotating a key

```ts
// 1. Give the new key as current and the earlier one as previous. Every row opens, and each save uses the new key.
const earlier = { id: 'key-2026-01', key: readKey('key-2026-01') };
const next = { id: 'key-2026-02', key: readKey('key-2026-02') };
const turned = new SealedCredentialStore(values, { current: next, previous: [earlier] }, scope);

// 2. Rotate each row.
await turned.rotate({ secretType: 'app-password', rowKey: 'account-1' }); // 'rotated'
await turned.rotate({ secretType: 'app-password', rowKey: 'account-1' }); // 'current': nothing is written
await turned.rotate({ secretType: 'app-password', rowKey: 'account-9' }); // 'absent': nothing is kept there

// 3. Once every row answers 'current', leave the earlier key out.
const after = new SealedCredentialStore(values, { current: next }, scope);
```

A row an earlier key sealed opens for as long as that key is among `previous`. Without it, `open` and `rotate` of a row nobody rotated throw `CredentialSealError` with the reason `key`, and the row stays as it was.

`rotate` reads a row and then writes it. When something else may write the same row at the same time, such as a `save` in another process, run both inside whatever serializes writes to that row, for example a transaction that locks it.

### Deleting a secret

```ts
await store.clear({ secretType: 'app-password', rowKey: 'account-1' });
await store.open({ secretType: 'app-password', rowKey: 'account-1' }); // null
```

`clear` calls your storage's `delete` for the storage key of that one secret and nothing else. It removes a row that does not open as well, so an account whose key is lost can be removed all the same. It makes no request to the provider: revoking the secret there is a separate step of your own. Other secrets under the same row key stay; to remove every secret of an account, clear each secret type you saved for it.

### A grant without a refresh token

The core's `SealedTokenStore` keeps a grant's refresh token and never its access token, so a grant that came without a refresh token does not outlast the process there. `saveAccessGrant` gives it the same seal as any other secret, under the secret type `oauth-access-grant` (exported as `ACCESS_GRANT_SECRET_TYPE`).

```ts
import { ACCESS_GRANT_SECRET_TYPE } from '@framers/agentos-ext-credential-vault';

declare const accessToken: string;
// The row key the app password was saved under: the grant is a row of its own and replaces nothing.
await store.saveAccessGrant('account-1', { accessToken, expiresAt: Date.now() + 3_600_000, metadata: { scope: 'write:posts' } });

const grant = await store.openAccessGrant('account-1'); // { accessToken, expiresAt, metadata }, or null
await store.rotate({ secretType: ACCESS_GRANT_SECRET_TYPE, rowKey: 'account-1' });
await store.clear({ secretType: ACCESS_GRANT_SECRET_TYPE, rowKey: 'account-1' });
```

`expiresAt` is in Unix epoch milliseconds. An id token is not kept. A grant with a refresh token is refused with a `TypeError` that names `SealedTokenStore`, and nothing is written.

### Errors

| What is wrong | What is thrown |
| --- | --- |
| The storage, the current key, a key or a name is missing or malformed; a value is not a nonempty string of well-formed Unicode; a grant has a refresh token, lacks its access token or a finite `expiresAt`, or has metadata that is not a plain object of strings (a date, a map or a class instance is refused) | `TypeError`, saying which |
| The kept text was sealed for other names, or its bytes changed | `CredentialSealError` with the reason `tampered` |
| The kept text names a key the store was not given | `CredentialSealError` with the reason `key` |
| What is kept is not a sealed text, or what opened under `oauth-access-grant` is not a grant | `CredentialSealError` with the reason `format` |

No message the store throws carries a value, a key or a name it was given, and the store writes to no log. An error your storage's own `get`, `set` or `delete` throws reaches you as it is.

## Notes

- Activation initializes the vault. Before activation and after deactivation, tools return `success: false` with "CredentialVaultService not initialized". Deactivation clears stored credentials.
- The passphrase derives the encryption key through `scryptSync` with a random 16-byte salt drawn for each vault. The salt is used once to derive the key and is not kept, and the key stays in process memory. Two vaults given the same passphrase derive the same key only when their independent random salts match, a 1 in 2^128 chance for a pair of vaults; only then would a sealed value copied out of one vault open in the other. Each stored value uses a random nonce.
- Setting or importing an existing platform and key overwrites its value, preserves `createdAt`, and updates `updatedAt`.
- `credentialsGet` returns the plaintext value in `data.value`. A missing credential returns `success: false`. Listing returns masked values and timestamps sorted by platform and key; masked values can reveal a prefix.
- `credentialsRotate` requires an existing credential and stores `refreshToken` as its new value. It returns `rotatedAt` in its result but does not write that timestamp to the stored entry. It makes no external token refresh request.
- JSON import accepts an array or an object with `platform`, `key`, and `value`. Entries with missing or empty fields are skipped and reported as errors.
- CSV import reads `platform`, `key`, and `value` from each line, trims those values, ignores blank lines, and skips the first nonblank line if it contains "platform", ignoring case. Its line parser handles quoted commas and escaped double quotes.
- Import results report `imported`, `skipped`, and any `errors`. Parse errors and skipped entries can appear in a result with `success: true`.
- The exported `CredentialVaultService` also exposes `deleteCredential` and `exportCredentials`. Export returns plaintext values. The pack registers no delete or export tool.

## License

Apache-2.0
