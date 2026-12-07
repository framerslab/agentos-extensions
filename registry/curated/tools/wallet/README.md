# Wallet

This pack gives an agent wallet balance, crypto transfer and transaction history tools for Solana, Ethereum, Base and Polygon, plus optional virtual card tools for Lithic. Chain adapters use `@solana/web3.js`, `@solana/spl-token` and `ethers`, and the Lithic adapter uses REST requests through `fetch`.

## Installation

```bash
npm install @framers/agentos-ext-wallet
```

Peer dependency: `@framers/agentos` with range `>=0.13.40`, the first release whose `@framers/agentos/auth` exports `sealSecret` and `openSecret`. Optional peers: `@solana/web3.js` with range `^1.0.0`, `@solana/spl-token` with range `^0.3.0`, and `ethers` with range `^6.0.0`.

## Usage

```ts
import { AgentOS } from '@framers/agentos';

const agentos = await AgentOS.create({
  extensionManifest: {
    packs: [
      {
        package: '@framers/agentos-ext-wallet',
        options: {
          chains: ['solana'],
          card: {
            enabled: true,
            defaultSpendLimitUsd: 500,
          },
        },
      },
    ],
  },
  extensionSecrets: {
    WALLET_MASTER_SECRET: process.env.WALLET_MASTER_SECRET!,
    LITHIC_API_KEY: process.env.LITHIC_API_KEY!,
  },
});
```

This registers crypto tools and enables the Lithic card tools. It does not create a wallet.

## Configuration

| Option | Secret id | Environment variable | Required | Default |
| --- | --- | --- | --- | --- |
| `enabled` | None | None | No | `true`, copied into the wallet configuration |
| `chains` | None | None | No | `['solana']` |
| `custodyMode` | None | None | No | `encrypted-hot` |
| `allowedTokens` | None | None | No | `['SOL', 'USDC']` |
| `spendingPolicy` | None | None | No | `DEFAULT_SPENDING_POLICY` |
| `spendingPolicy.dailyLimitUsd` | None | None | Yes when supplying a custom policy | `50` USD in the default policy |
| `spendingPolicy.perTransactionLimitUsd` | None | None | Yes when supplying a custom policy | `20` USD in the default policy |
| `spendingPolicy.monthlyLimitUsd` | None | None | Yes when supplying a custom policy | `500` USD in the default policy |
| `spendingPolicy.categoryBudgets` | None | None | Yes when supplying a custom policy | `[]` in the default policy |
| `spendingPolicy.categoryBudgets[].category` | None | None | Yes for a category budget | No default |
| `spendingPolicy.categoryBudgets[].dailyLimitUsd` | None | None | Yes for a category budget | No default |
| `spendingPolicy.categoryBudgets[].monthlyLimitUsd` | None | None | Yes for a category budget | No default |
| `spendingPolicy.requireApprovalAboveUsd` | None | None | Yes when supplying a custom policy | `10` USD in the default policy |
| `spendingPolicy.blockedCategories` | None | None | Yes when supplying a custom policy | `[]` in the default policy |
| `spendingPolicy.allowedAddresses` | None | None | No | Unset |
| `spendingPolicy.blockedAddresses` | None | None | No | Unset |
| `card` | None | None | No | Unset, card tools are omitted |
| `card.enabled` | None | None | No | Unset, card tools are omitted |
| `card.defaultSpendLimitUsd` | None | None | Yes for a configured card limit | No factory default; `DEFAULT_CARD_CONFIG` specifies `500` USD |
| None | `WALLET_MASTER_SECRET` | `WALLET_MASTER_SECRET` | Yes, manifest | `dev-secret-change-me` in the factory |
| None | `LITHIC_API_KEY` | `LITHIC_API_KEY` | No, optional in manifest | Empty string |
| None | `LITHIC_WEBHOOK_SECRET` | None | No, optional in manifest | Not read by the implementation |
| None, Lithic environment | None | `NODE_ENV` | No | Sandbox unless the value is `production` |
| None, SOL reference USD price | None | `WALLET_PRICE_SOL_USD` | No | `1` USD |
| None, ETH reference USD price | None | `WALLET_PRICE_ETH_USD` | No | `1` USD |
| None, USDC reference USD price | None | `WALLET_PRICE_USDC_USD` | No | `1` USD |
| None, USDT reference USD price | None | `WALLET_PRICE_USDT_USD` | No | `1` USD |

Secrets resolve through `getSecret`, then `secrets`, then the corresponding environment variable. Missing master credentials use the factory's development secret despite the manifest requirement. Missing Lithic credentials leave an empty API authorization value; the factory does not reject them.

A supplied `spendingPolicy` replaces the default policy without merging fields. `card` is passed through without applying `DEFAULT_CARD_CONFIG`. Reference prices accept finite positive environment values and otherwise use the defaults above.

## Tools

| Tool | What it does |
| --- | --- |
| `check_wallet_balance` | Returns a wallet's blockchain balance in raw units and formatted token units. |
| `send_crypto` | Sends cryptocurrency to a destination address with spending policy checks. |
| `wallet_transaction_history` | Shows recent wallet transfers with amounts, status and categories. |
| `issue_virtual_card` | Issues a virtual debit card for online purchases, subscriptions and API payments. |
| `card_status` | Returns the virtual card's state, spending limit and card type. |
| `freeze_card` | Freezes the virtual card to pause transactions. |
| `unfreeze_card` | Resumes transaction processing for the virtual card. |
| `card_spending_summary` | Returns daily or monthly card spending grouped by category. |
| `pay_with_card` | Retrieves card number, CVV and expiry, with a spending policy check when an estimated amount is supplied. |

Card tools are registered only when `card.enabled` is truthy.

### `check_wallet_balance` parameters

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `chain` | `string`, enum: `solana`, `ethereum`, `base`, `polygon` | No | Blockchain to query. Defaults to `solana`. |
| `token` | `string`, enum: `SOL`, `ETH`, `USDC`, `USDT` | No | Token to check. Omit for native token (`SOL`/`ETH`). |

### `send_crypto` parameters

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `to` | `string` | Yes | Destination wallet address. |
| `amount` | `string` | Yes | Amount to send in human-readable units (e.g. "0.5" for 0.5 SOL). |
| `chain` | `string`, enum: `solana`, `ethereum`, `base`, `polygon` | No | Blockchain to use. Defaults to `solana`. |
| `token` | `string`, enum: `SOL`, `ETH`, `USDC`, `USDT` | No | Token to send. Defaults to native token (`SOL`/`ETH`). |
| `category` | `string`, enum: `api_costs`, `web_services`, `shopping`, `subscriptions`, `transfers`, `defi`, `dining`, `travel`, `entertainment`, `utilities`, `other` | No | Spending category for budget tracking. Defaults to `transfers`. |
| `description` | `string` | No | Optional note for the transaction log. |

### `wallet_transaction_history` parameters

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `chain` | `string`, enum: `solana`, `ethereum`, `base`, `polygon` | No | Blockchain to query. Defaults to `solana`. |
| `limit` | `integer`, minimum `1`, maximum `50` | No | Max number of transactions to return. Defaults to `10`. |

### `issue_virtual_card` parameters

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `memo` | `string` | No | Optional label for the card (e.g. "API subscriptions"). |
| `spendLimitUsd` | `number` | No | Monthly spending limit in USD. Uses the default from config if omitted. |

### `card_status` parameters

The input schema is an empty object with no parameters.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |

### `freeze_card` parameters

The input schema is an empty object with no parameters.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |

### `unfreeze_card` parameters

The input schema is an empty object with no parameters.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |

### `card_spending_summary` parameters

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `period` | `string`, enum: `day`, `month` | No | Time period for the summary. Defaults to `month`. |

### `pay_with_card` parameters

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `estimatedAmountUsd` | `number` | No | Estimated transaction amount in USD for spending policy pre-check. |
| `category` | `string`, enum: `api_costs`, `web_services`, `shopping`, `subscriptions`, `transfers`, `defi`, `dining`, `travel`, `entertainment`, `utilities`, `other` | No | Spending category for budget tracking. Defaults to `shopping`. |
| `description` | `string` | No | What the payment is for (logged for audit trail). |

## Sealed keys

`AgentWalletManager.createWallet` seals the wallet's private key with [`sealSecret`](https://github.com/framerslab/agentos/blob/master/docs/features/OAUTH_AUTH.md#sealed-secrets) and stores the sealed text in the record's `encryptedKey`: `v1.<keyId>.<base64url(nonce | ciphertext | tag)>`, AES-256-GCM with a random 96-bit nonce for each seal.

| Part | What it is |
| --- | --- |
| Key | 32 bytes for each wallet: scrypt (N = 16384) over the master secret and the wallet's random 32-byte salt, which the record keeps in `keyDerivationSalt`. |
| Key id | The first 16 hex characters of HMAC-SHA256(key, `agentos-seal-key-id`): a fingerprint of the wallet's derived key. The pack computes it; it is not configurable. Two wallets under one master secret carry different ids, and the id does not reveal the key or the master secret. |
| Context | The record's identity, as the JSON text of `["wallet", id]`, bound as additional authenticated data. A sealed key copied into another wallet's record does not open there, even with its salt copied beside it. |

A store returns each record with the `id` and the `encryptedKey` it was saved with. The sealed text is 143 characters for a 64-byte key (Solana) and 100 for a 32-byte key (the EVM chains); the value releases before 0.3.0 stored was 124 and 80. `createWallet` reads the record back after saving it and throws `WalletKeyError`, whose message ends "do not fund this wallet", when the store answers no record, a record whose `encryptedKey` is not the text written, or one that does not open to the key that was sealed. An address is handed out only for a key the store kept as written.

A store may implement `deleteWallet(agentId, chain)`. When it does, `createWallet` removes a record it saved and could not read back as written (one with the address just generated) before it throws, so the address is not served and a later `createWallet` for the agent and chain can run. Without it the record stays in the store: `getWallet` still answers its address, `createWallet` for that agent and chain throws because a wallet exists, and the host removes the record.

To turn the master secret over, construct the manager with the new secret as `masterSecret` and the earlier one in `previousMasterSecrets`. A key sealed under an earlier secret still opens, and `resealWallet(agentId, chain)` seals it under `masterSecret`. An earlier secret can be dropped once `resealWallet` has returned for every wallet it sealed. The pack factory keeps wallets in memory and takes one master secret.

A sealed key that does not open throws `WalletKeyError`, exported by the pack, whose `reason` is one of:

| Reason | When |
| --- | --- |
| `format` | The value is not a version 1 sealed text, or a value in the earlier form is too short to hold a nonce and a tag. |
| `key` | No master secret the manager holds derives the key the sealed text names. |
| `tampered` | The key, the bytes or the record differ from what was sealed. A value in the earlier form that no master secret opens reports this reason, since it names no key. |

`sendNative` throws it before a transaction is recorded or signed, and `send_crypto` returns it as `success: false` with the message `wallet: the wallet's sealed key did not open (<reason>)`. The message carries no private key, derived key or master secret.

### Keys in the form releases before 0.3.0 wrote

Releases before 0.3.0 stored `encryptedKey` as base64(nonce | tag | ciphertext): AES-256-GCM under the same per-wallet key, with no key id and no additional authenticated data. A record in that form still opens. A value without the `v1.` prefix goes to a reader kept for it (`openLegacyWalletKey` in `src/sealing.ts`), which tries the current master secret and then each earlier one. A value with the `v1.` prefix is opened by `openSecret` alone: when it does not open, that is the error, and the earlier reader is never tried on it.

Sending leaves the record as it is. `resealWallet(agentId, chain)` is the write that seals an existing wallet's key in the current form, and the only call that writes an existing wallet record:

1. It opens the stored key. A key that does not open throws, and nothing is written.
2. It seals the key with `sealSecret` under the current master secret's key for that wallet, and opens the new text again to the same bytes.
3. It saves the record with the new text, every other field as it was.
4. It reads the record back. The reseal counts only when the store answers the wallet with the very text written and that text opens to the same key; a record that still opens through an earlier master secret does not count. Otherwise it writes the earlier record back and throws `WalletKeyError`. When the read itself fails, it writes the earlier record back and throws the store's error. When the store answers a record with another `id`, that wallet belongs to another writer: it is left in place and the call throws `WalletKeyError`.
5. When writing the earlier record back fails as well, it throws an `Error` whose `cause` is the failure that started the write-back. The store may then hold either sealed text, and both open, so keep every master secret until a reseal returns.

It returns `true` when it rewrote the record and `false` when the key is already sealed under the current master secret. Calls to `createWallet` and `resealWallet` for one agent and chain through one manager run one after another. A reseal that fails never writes its earlier record over one that finished, and two overlapping `createWallet` calls cannot both find no wallet. The second throws because a wallet exists, so it never replaces a record whose address the first handed out. Managers that share a store do not coordinate with each other, so run each wallet's creation and reseals through one manager. Until a record is resealed, its key is not bound to its record.

## Notes

The factory uses in-memory wallet, card and spending ledger stores. Records and budget totals do not persist across pack recreation. It creates no wallets and exposes no wallet creation tool or manager handle. Crypto tools fail when the agent has no wallet. The exported `AgentWalletManager` and tool factories support a separately constructed manager with caller-provided stores and adapters.

Tools identify the agent through `context.gmiId`. They declare `capability:wallet`; crypto sending also declares `capability:wallet_send`. Card tools declare `capability:wallet_card`, and payment detail retrieval also declares `capability:wallet_card_pay`.

`enabled`, `custodyMode` and `allowedTokens` are copied into configuration but do not gate registration or execution. Wallet creation seals private keys regardless of the custody mode. Chain adapters default to mainnet RPC endpoints and load their optional peers when needed. Missing peers return dependency errors. Balance results are cached for `30000` ms.

`send_crypto` signs and broadcasts native transfers, spends funds and records successful spending against the policy. It treats `SOL` as native on Solana and `ETH` as native on every EVM chain, including Polygon. It rejects `USDC` and `USDT` transfers despite their presence in the schema. Spending checks use configurable reference USD prices rather than a live price feed. Transactions above the approval threshold return an approval-required error before signing; the tool provides no approval continuation.

Lithic operations create virtual cards and change card state through API requests. Issuance rejects an existing card for the agent and sets a monthly provider spending limit. `card_status` reads the stored record. Issuance does not install blocked-category MCC rules because `getBlockedMccs` returns an empty array.

`pay_with_card` reveals sensitive card details and does not submit a payment. It checks policy only when `estimatedAmountUsd` is supplied and does not enforce the policy's approval flag. Its `description` parameter is not read during execution. Missing PAN data returns an error.

Card summaries use locally recorded pending and settled transactions. `CardManager.processWebhookTransaction` maps merchant category codes and records card spending, but the pack registers no webhook handler and does not read `LITHIC_WEBHOOK_SECRET`.

## License

Apache-2.0
