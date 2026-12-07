// @ts-nocheck
/**
 * @fileoverview Core wallet lifecycle manager for agent personal wallets.
 *
 * Handles keypair generation, encrypted storage, balance queries, transaction
 * signing, and broadcasting across multiple chains. Works with the
 * SpendingPolicyEnforcer for guardrailed autonomous spending.
 *
 * @module wunderland/wallet/AgentWalletManager
 */

import { randomBytes } from 'node:crypto';
import { v4 as uuidv4 } from 'uuid';

import type {
  AgentWalletRecord,
  ChainId,
  IChainWalletAdapter,
  SpendCategory,
  TokenSymbol,
  WalletConfig,
  WalletTransactionRecord,
  WalletTxStatus,
} from './types.js';
import type { SpendingPolicyEnforcer } from './SpendingPolicyEnforcer.js';
import {
  SEALED_PREFIX,
  WalletKeyError,
  asWalletKeyError,
  deriveKey,
  keyIdOf,
  openWalletKey,
  sameBytes,
  sealWalletKey,
} from './sealing.js';

// ---------------------------------------------------------------------------
// DB store interface (agnostic — callers provide SQLite/Postgres impl)
// ---------------------------------------------------------------------------

export interface IWalletStore {
  /** The agent's wallet on `chain`, with the `id`, `encryptedKey` and `keyDerivationSalt` it was saved with. */
  getWallet(agentId: string, chain: ChainId): Promise<AgentWalletRecord | null>;
  getAllWallets(agentId: string): Promise<AgentWalletRecord[]>;
  /** Writes the record, replacing the agent's wallet on the same chain. */
  saveWallet(record: AgentWalletRecord): Promise<void>;
  /**
   * Removes the agent's wallet on `chain`. Optional: `createWallet` calls it to remove a record it saved and could not
   * read back as written, so the address is not served and a later `createWallet` can run.
   */
  deleteWallet?(agentId: string, chain: ChainId): Promise<void>;
  insertTransaction(record: WalletTransactionRecord): Promise<void>;
  updateTransactionStatus(id: string, status: WalletTxStatus, txHash?: string): Promise<void>;
  getTransactions(walletId: string, limit?: number): Promise<WalletTransactionRecord[]>;
}

// ---------------------------------------------------------------------------
// AgentWalletManager
// ---------------------------------------------------------------------------

export interface AgentWalletManagerOptions {
  /** Master secret for key encryption. Should come from env (WALLET_MASTER_SECRET). */
  masterSecret: string;
  /**
   * Master secrets that sealed wallets before a turnover. A key sealed under one of them still opens, and
   * `resealWallet` seals it under `masterSecret`. Keep a secret here until every wallet it sealed is resealed.
   */
  previousMasterSecrets?: readonly string[];
  walletConfig: WalletConfig;
  store: IWalletStore;
  policyEnforcer: SpendingPolicyEnforcer;
  /** Chain adapters keyed by ChainId. */
  adapters: Map<ChainId, IChainWalletAdapter>;
}

export class AgentWalletManager {
  private readonly masterSecret: string;
  /** The master secrets whose keys open a sealed key: the current one, then the earlier ones. */
  private readonly masterSecrets: readonly string[];
  /**
   * For each agent and chain with a `createWallet` or `resealWallet` running, a promise that settles when the last call
   * queued for it has finished.
   */
  private readonly slots = new Map<string, Promise<void>>();
  readonly walletConfig: WalletConfig;
  private readonly store: IWalletStore;
  private readonly policy: SpendingPolicyEnforcer;
  private readonly adapters: Map<ChainId, IChainWalletAdapter>;

  /** In-memory balance cache: `${agentId}:${chain}:${token}` → { value, ts }. */
  private balanceCache = new Map<string, { value: bigint; ts: number }>();
  private readonly cacheTtlMs = 30_000;

  constructor(opts: AgentWalletManagerOptions) {
    this.masterSecret = opts.masterSecret;
    this.masterSecrets = [opts.masterSecret, ...(opts.previousMasterSecrets ?? [])];
    this.walletConfig = opts.walletConfig;
    this.store = opts.store;
    this.policy = opts.policyEnforcer;
    this.adapters = opts.adapters;
  }

  // -----------------------------------------------------------------------
  // Wallet lifecycle
  // -----------------------------------------------------------------------

  /**
   * Create a new wallet for the agent on the specified chain.
   *
   * Calls to `createWallet` and `resealWallet` for one agent and chain through one manager run one after another, so
   * two overlapping calls cannot both find no wallet and the second cannot replace a record whose address the first
   * handed out: it throws because a wallet exists. Managers that share a store do not coordinate with each other.
   */
  async createWallet(agentId: string, chain: ChainId): Promise<AgentWalletRecord> {
    return this.inSlot(agentId, chain, () => this.createOnce(agentId, chain));
  }

  /** One wallet creation; `createWallet` runs it in the agent and chain's queue. */
  private async createOnce(agentId: string, chain: ChainId): Promise<AgentWalletRecord> {
    const adapter = this.getAdapter(chain);

    // Check if wallet already exists
    const existing = await this.store.getWallet(agentId, chain);
    if (existing) {
      throw new Error(`Agent ${agentId} already has a ${chain} wallet at ${existing.address}`);
    }

    const { publicKey, secretKey } = await adapter.generateKeypair();

    // Seal the secret key under a key derived for this wallet alone, bound to the record's id.
    const id = uuidv4();
    const salt = randomBytes(32);
    const encryptedKey = sealWalletKey(secretKey, deriveKey(this.masterSecret, salt), id);

    const record: AgentWalletRecord = {
      id,
      agentId,
      chain,
      address: publicKey,
      encryptedKey,
      keyDerivationSalt: salt.toString('hex'),
      createdAt: Date.now(),
    };

    await this.store.saveWallet(record);

    // The address is handed out only for a key the store gives back as it was written. A store that keeps nothing,
    // shortens the sealed text or changes the record's id would otherwise hold a wallet nobody can sign for.
    const stored = await this.store.getWallet(agentId, chain);
    const reason = this.keptAsWritten(stored, record, secretKey);
    if (reason) {
      // The record this call saved (its address is the key pair generated above) is removed when the store can remove
      // it, so the address is not served. A record with another address belongs to another writer and stays.
      let removal = '';
      let removalError: unknown;
      if (stored && stored.address === record.address && typeof this.store.deleteWallet === 'function') {
        try {
          await this.store.deleteWallet(agentId, chain);
          removal = '; the record was removed';
        } catch (err) {
          removal = '; removing the record failed';
          removalError = err;
        }
      }
      throw new WalletKeyError(
        reason,
        stored
          ? `wallet: the store did not return the ${chain} wallet's sealed key as it was written (${reason})${removal}; do not fund this wallet`
          : `wallet: the store answered no ${chain} wallet after it was saved; do not fund this wallet`,
        removalError === undefined ? undefined : { cause: removalError },
      );
    }
    return record;
  }

  /**
   * Seals a wallet's private key again in the current form: with `sealSecret`, under the key derived from the current
   * master secret and the wallet's salt, bound to the record's id. It is the write that brings a key sealed by a
   * release before 0.3.0, or under an earlier master secret, to the current form; no other call writes an existing
   * wallet record.
   *
   * The stored record is replaced only by a sealed key that has already opened to the same private key, and the
   * record is read back afterwards. The reseal counts only when the store answers the record with the very text
   * written, and that text opens to the same key. Otherwise the earlier record is written back and the call throws,
   * unless the store answers a record with another id: that wallet belongs to another writer and is left in place.
   *
   * Calls to `resealWallet` and `createWallet` for one agent and chain through one manager run one after another, so a
   * reseal that fails never writes its earlier record over one that finished. Managers that share a store do not
   * coordinate with each other, so a wallet's creation and reseals go through one manager.
   *
   * @returns True when the record was rewritten, false when its key is already sealed under the current master secret.
   * @throws WalletKeyError when the stored key does not open (nothing is written), when the store does not keep the
   * new sealed text (the earlier record is written back), or when the store answers another wallet (left in place).
   * The store's own error when its read-back fails (the earlier record is written back). An `Error` whose `cause` is
   * one of those when writing the earlier record back fails too: the store may then hold either sealed text, so keep
   * every master secret until a reseal returns.
   */
  async resealWallet(agentId: string, chain: ChainId): Promise<boolean> {
    return this.inSlot(agentId, chain, () => this.resealOnce(agentId, chain));
  }

  /**
   * Runs `task` after every `createWallet` and `resealWallet` call queued before it for the same agent and chain has
   * settled, and answers its result.
   */
  private async inSlot<T>(agentId: string, chain: ChainId, task: () => Promise<T>): Promise<T> {
    const slot = JSON.stringify([agentId, chain]);
    const earlier = this.slots.get(slot) ?? Promise.resolve();
    const run = earlier.then(task);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.slots.set(slot, settled);
    try {
      return await run;
    } finally {
      if (this.slots.get(slot) === settled) this.slots.delete(slot);
    }
  }

  /** One reseal of one wallet; `resealWallet` runs it in the agent and chain's queue. */
  private async resealOnce(agentId: string, chain: ChainId): Promise<boolean> {
    const wallet = await this.requireWallet(agentId, chain);
    const secretKey = this.openKey(wallet);

    const key = deriveKey(this.masterSecret, Buffer.from(wallet.keyDerivationSalt, 'hex'));
    const sealedNow = wallet.encryptedKey;
    if (sealedNow.startsWith(SEALED_PREFIX) && sealedNow.split('.')[1] === keyIdOf(key)) return false;

    // Sealed, and opened again, before the store is touched.
    const written: AgentWalletRecord = { ...wallet, encryptedKey: sealWalletKey(secretKey, key, wallet.id) };
    await this.store.saveWallet(written);

    // The earlier record opened a moment ago. It goes back whenever the store does not answer this wallet with the
    // text just written: a read that fails, no record, or a sealed key the store kept, shortened or changed.
    let stored: AgentWalletRecord | null;
    try {
      stored = await this.store.getWallet(agentId, chain);
    } catch (err) {
      await this.writeBack(wallet, err);
      throw err;
    }
    const reason = this.keptAsWritten(stored, written, secretKey);
    if (!reason) return true;
    if (stored && stored.id !== wallet.id) {
      throw new WalletKeyError(
        'tampered',
        `wallet: the store answered another ${chain} wallet after the resealed key was written; that wallet was left in place`,
      );
    }
    const failure = new WalletKeyError(
      reason,
      stored
        ? `wallet: the store did not keep the ${chain} wallet's resealed key (${reason}); the earlier sealed key was written back`
        : `wallet: the store answered no ${chain} wallet after its resealed key was written; the earlier sealed key was written back`,
    );
    await this.writeBack(wallet, failure);
    throw failure;
  }

  /**
   * Writes a wallet's earlier record back after a reseal the store did not confirm.
   *
   * @param wallet The record as it was before the reseal.
   * @param failure Why the reseal is undone.
   * @throws Error, with `failure` as its cause, when the write fails.
   */
  private async writeBack(wallet: AgentWalletRecord, failure: unknown): Promise<void> {
    try {
      await this.store.saveWallet(wallet);
    } catch {
      throw new Error(
        `wallet: the ${wallet.chain} wallet's resealed key was not confirmed, and writing the earlier sealed key back failed; the store may hold either sealed key, so keep every master secret until resealWallet returns`,
        { cause: failure },
      );
    }
  }

  /** Get an existing wallet or null. */
  async getWallet(agentId: string, chain: ChainId): Promise<AgentWalletRecord | null> {
    return this.store.getWallet(agentId, chain);
  }

  /** Get all wallets for an agent. */
  async getAllWallets(agentId: string): Promise<AgentWalletRecord[]> {
    return this.store.getAllWallets(agentId);
  }

  // -----------------------------------------------------------------------
  // Balance queries (cached)
  // -----------------------------------------------------------------------

  /** Get native token balance (e.g. SOL, ETH). */
  async getBalance(agentId: string, chain: ChainId): Promise<bigint> {
    const wallet = await this.requireWallet(agentId, chain);
    const cacheKey = `${agentId}:${chain}:native`;
    const cached = this.balanceCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < this.cacheTtlMs) return cached.value;

    const adapter = this.getAdapter(chain);
    const balance = await adapter.getBalance(wallet.address);
    this.balanceCache.set(cacheKey, { value: balance, ts: Date.now() });
    return balance;
  }

  /** Get token balance (e.g. USDC on Solana). */
  async getTokenBalance(agentId: string, chain: ChainId, tokenMint: string): Promise<bigint> {
    const wallet = await this.requireWallet(agentId, chain);
    const cacheKey = `${agentId}:${chain}:${tokenMint}`;
    const cached = this.balanceCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < this.cacheTtlMs) return cached.value;

    const adapter = this.getAdapter(chain);
    const balance = await adapter.getTokenBalance(wallet.address, tokenMint);
    this.balanceCache.set(cacheKey, { value: balance, ts: Date.now() });
    return balance;
  }

  // -----------------------------------------------------------------------
  // Spending (with policy enforcement)
  // -----------------------------------------------------------------------

  /**
   * Send native token with spending policy enforcement.
   * Returns the transaction record (pending until broadcast confirms).
   */
  async sendNative(
    agentId: string,
    chain: ChainId,
    to: string,
    amountRaw: bigint,
    amountUsd: number,
    category: SpendCategory,
    description?: string,
  ): Promise<WalletTransactionRecord> {
    // Enforce spending policy
    const check = await this.policy.canSpend(agentId, amountUsd, category, to);
    if (!check.allowed) {
      throw new SpendingPolicyViolation(check.reason || 'Spending policy violation');
    }
    if (check.requiresApproval) {
      throw new ApprovalRequiredError(amountUsd, category);
    }

    const wallet = await this.requireWallet(agentId, chain);
    const adapter = this.getAdapter(chain);
    const secretKey = this.openKey(wallet);

    // Create pending transaction record
    const txRecord: WalletTransactionRecord = {
      id: uuidv4(),
      walletId: wallet.id,
      direction: 'outbound',
      toAddress: to,
      fromAddress: wallet.address,
      amountRaw: amountRaw.toString(),
      amountUsd,
      token: nativeTokenForChain(chain),
      category,
      status: 'pending',
      description,
      createdAt: Date.now(),
    };
    await this.store.insertTransaction(txRecord);

    try {
      // Sign and broadcast
      const signedTx = await adapter.signTransfer(secretKey, to, amountRaw);
      const txHash = await adapter.broadcast(signedTx);

      // Update record
      await this.store.updateTransactionStatus(txRecord.id, 'confirmed', txHash);
      txRecord.status = 'confirmed';
      txRecord.txHash = txHash;

      // Record in spending ledger
      await this.policy.recordSpend(agentId, amountUsd, category);

      // Invalidate balance cache
      this.balanceCache.delete(`${agentId}:${chain}:native`);
    } catch (err) {
      await this.store.updateTransactionStatus(txRecord.id, 'failed');
      txRecord.status = 'failed';
      throw err;
    }

    return txRecord;
  }

  /** Get recent transactions for a wallet. */
  async getTransactionHistory(agentId: string, chain: ChainId, limit = 20): Promise<WalletTransactionRecord[]> {
    const wallet = await this.requireWallet(agentId, chain);
    return this.store.getTransactions(wallet.id, limit);
  }

  // -----------------------------------------------------------------------
  // Internal helpers
  // -----------------------------------------------------------------------

  private getAdapter(chain: ChainId): IChainWalletAdapter {
    const adapter = this.adapters.get(chain);
    if (!adapter) {
      throw new Error(`No wallet adapter registered for chain: ${chain}`);
    }
    return adapter;
  }

  private async requireWallet(agentId: string, chain: ChainId): Promise<AgentWalletRecord> {
    const wallet = await this.store.getWallet(agentId, chain);
    if (!wallet) {
      throw new Error(`No ${chain} wallet found for agent ${agentId}. Create one first.`);
    }
    return wallet;
  }

  /**
   * Opens a wallet's sealed private key with the current master secret or an earlier one.
   *
   * @throws WalletKeyError when the key does not open.
   */
  private openKey(wallet: AgentWalletRecord): Uint8Array {
    return openWalletKey(wallet, this.masterSecrets);
  }

  /**
   * Whether a record the store answered holds `secretKey`: undefined when it opens to that key, otherwise the reason
   * it does not.
   */
  private keptKey(stored: AgentWalletRecord, secretKey: Uint8Array): WalletKeyError['reason'] | undefined {
    try {
      return sameBytes(this.openKey(stored), secretKey) ? undefined : 'tampered';
    } catch (err) {
      return asWalletKeyError(err).reason;
    }
  }

  /**
   * Whether the store answered a record as it was written: undefined when it holds the sealed text written and that
   * text opens to `secretKey` as the record answered, otherwise the reason (`format` for no record, `tampered` for
   * another text). A record that opens through an earlier master secret but is not the text written does not count.
   */
  private keptAsWritten(
    stored: AgentWalletRecord | null,
    written: AgentWalletRecord,
    secretKey: Uint8Array,
  ): WalletKeyError['reason'] | undefined {
    if (!stored) return 'format';
    if (stored.encryptedKey !== written.encryptedKey) return 'tampered';
    return this.keptKey(stored, secretKey);
  }
}

// ---------------------------------------------------------------------------
// Error classes
// ---------------------------------------------------------------------------

export { WalletKeyError } from './sealing.js';
export type { WalletKeyReason } from './sealing.js';

export class SpendingPolicyViolation extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'SpendingPolicyViolation';
  }
}

export class ApprovalRequiredError extends Error {
  constructor(
    public readonly amountUsd: number,
    public readonly category: SpendCategory,
  ) {
    super(
      `Transaction of $${amountUsd.toFixed(2)} in category "${category}" requires human approval.`,
    );
    this.name = 'ApprovalRequiredError';
  }
}

// ---------------------------------------------------------------------------
// Utility
// ---------------------------------------------------------------------------

function nativeTokenForChain(chain: ChainId): TokenSymbol {
  switch (chain) {
    case 'solana': return 'SOL';
    case 'ethereum': return 'ETH';
    case 'base': return 'ETH';
    case 'polygon': return 'ETH'; // MATIC wraps to ETH for simplicity
    default: return 'ETH';
  }
}
