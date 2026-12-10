# Credential vault

This pack gives an agent tools to store, retrieve, list, rotate, and import credentials scoped by platform and key. It seals each value with `sealSecret` from `@framers/agentos/auth` (`AES-256-GCM`) and keeps credentials in memory.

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
