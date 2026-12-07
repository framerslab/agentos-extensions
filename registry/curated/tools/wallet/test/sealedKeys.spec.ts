// @ts-nocheck
/**
 * @fileoverview How the wallet seals a private key. Every key the wallet writes goes through sealSecret: the key's id
 * is in the sealed text and the record's id is bound as additional authenticated data. A key a release before 0.3.0
 * sealed still opens, and resealWallet writes it in the same form.
 */

import { createCipheriv, createHmac, randomBytes, scryptSync } from 'node:crypto';
import { describe, it, expect, vi } from 'vitest';
import { openSecret } from '@framers/agentos/auth';
import { AgentWalletManager, WalletKeyError } from '../src/index.js';
import { SpendingPolicyEnforcer } from '../src/SpendingPolicyEnforcer.js';
import { createSendCryptoTool } from '../src/tools/SendCryptoTool.js';
import type { AgentWalletRecord, ChainId, IChainWalletAdapter, WalletTxStatus } from '../src/types.js';
import { DEFAULT_SPENDING_POLICY } from '../src/types.js';

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

const SEALED = /^v1\.[0-9a-f]{16}\.[A-Za-z0-9_-]+$/;
const AGENT = 'agent-sealed-keys';
const OTHER_AGENT = 'agent-sealed-keys-other';
const SECRET = 'first-master-secret-for-sealed-keys';
const NEXT_SECRET = 'second-master-secret-for-sealed-keys';

function createAdapter(): IChainWalletAdapter {
  return {
    chain: 'solana',
    generateKeypair: vi.fn(async () => ({
      publicKey: `solana-pub-${randomBytes(4).toString('hex')}`,
      secretKey: new Uint8Array(randomBytes(64)),
    })),
    getBalance: vi.fn(async () => 1_000_000_000n),
    getTokenBalance: vi.fn(async () => 50_000_000n),
    signTransfer: vi.fn(async () => new Uint8Array([1, 2, 3])),
    signTokenTransfer: vi.fn(async () => new Uint8Array([4, 5, 6])),
    broadcast: vi.fn(async () => 'tx-hash-sealed-keys'),
    getTransactionStatus: vi.fn(async () => 'confirmed' as WalletTxStatus),
  };
}

function createStore() {
  const wallets = new Map<string, AgentWalletRecord>();
  const txs = new Map<string, any[]>();
  return {
    wallets,
    txs,
    async getWallet(agentId: string, chain: ChainId) {
      return wallets.get(`${agentId}:${chain}`) || null;
    },
    async getAllWallets(agentId: string) {
      return [...wallets.values()].filter((w) => w.agentId === agentId);
    },
    async saveWallet(record: AgentWalletRecord) {
      wallets.set(`${record.agentId}:${record.chain}`, record);
    },
    async insertTransaction(record: any) {
      const list = txs.get(record.walletId) || [];
      list.push(record);
      txs.set(record.walletId, list);
    },
    async updateTransactionStatus(id: string, status: string, txHash?: string) {
      for (const [, list] of txs) {
        const tx = list.find((t: any) => t.id === id);
        if (tx) {
          tx.status = status;
          if (txHash) tx.txHash = txHash;
        }
      }
    },
    async getTransactions(walletId: string, limit = 20) {
      return (txs.get(walletId) || []).slice(-limit).reverse();
    },
  };
}

function createLedger() {
  const entries: any[] = [];
  return {
    async sumByPeriod(agentId: string, periodKey: string) {
      return entries.filter((e) => e.agentId === agentId && e.periodKey === periodKey).reduce((sum, e) => sum + e.amountUsd, 0);
    },
    async sumByCategoryAndPeriod(agentId: string, category: string, periodKey: string) {
      return entries
        .filter((e) => e.agentId === agentId && e.category === category && e.periodKey === periodKey)
        .reduce((sum, e) => sum + e.amountUsd, 0);
    },
    async insert(entry: any) {
      entries.push(entry);
    },
  };
}

/** A manager over a store and an adapter the test keeps, so several managers can share one store. */
function createManager(options: { masterSecret?: string; previousMasterSecrets?: string[]; store?: any; adapter?: IChainWalletAdapter } = {}) {
  const adapter = options.adapter ?? createAdapter();
  const store = options.store ?? createStore();
  const manager = new AgentWalletManager({
    masterSecret: options.masterSecret ?? SECRET,
    previousMasterSecrets: options.previousMasterSecrets,
    walletConfig: { enabled: true, chains: ['solana'], custodyMode: 'encrypted-hot', allowedTokens: ['SOL'], spendingPolicy: DEFAULT_SPENDING_POLICY },
    store,
    policyEnforcer: new SpendingPolicyEnforcer(DEFAULT_SPENDING_POLICY, createLedger()),
    adapters: new Map<ChainId, IChainWalletAdapter>([['solana', adapter]]),
  });
  return { manager, adapter, store };
}

/** The wallet's key as every release derives it: scrypt over the master secret and the wallet's salt. */
function walletKey(masterSecret: string, saltHex: string): Buffer {
  return scryptSync(masterSecret, Buffer.from(saltHex, 'hex'), 32, { N: 16384 });
}

/**
 * The encrypt of the releases before 0.3.0, kept here as the fixture writer: AES-256-GCM under the wallet's key,
 * packed as base64(nonce | tag | ciphertext), with no key id and no additional authenticated data.
 */
function legacyEncrypt(data: Uint8Array, masterSecret: string, salt: Buffer): string {
  const key = scryptSync(masterSecret, salt, 32, { N: 16384 });
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString('base64');
}

/** A wallet record as a release before 0.3.0 stored it. */
function legacyRecord(agentId: string, secretKey: Uint8Array, masterSecret = SECRET): AgentWalletRecord {
  const salt = randomBytes(32);
  return {
    id: `wallet-record-of-${agentId}`,
    agentId,
    chain: 'solana',
    address: `solana-address-of-${agentId}`,
    encryptedKey: legacyEncrypt(secretKey, masterSecret, salt),
    keyDerivationSalt: salt.toString('hex'),
    createdAt: 1_700_000_000_000,
  };
}

/** Sends a small native transfer, the public path that opens a wallet's key. */
function send(manager: AgentWalletManager, agentId = AGENT) {
  return manager.sendNative(agentId, 'solana', 'destination-address', 100n, 1, 'transfers');
}

/** The private key the adapter was asked to sign with in its latest call. */
function signedWith(adapter: IChainWalletAdapter): Uint8Array {
  const calls = (adapter.signTransfer as any).mock.calls;
  return calls[calls.length - 1][0];
}

/** The same value with one character changed, well inside it so every bit of the character counts. */
function tamper(value: string, from = value.lastIndexOf('.') + 1): string {
  const at = from + 5;
  return value.slice(0, at) + (value[at] === 'A' ? 'B' : 'A') + value.slice(at + 1);
}

/* ------------------------------------------------------------------ */
/*  Tests                                                              */
/* ------------------------------------------------------------------ */

describe('sealed wallet keys', () => {
  describe('a key a release before 0.3.0 sealed', () => {
    it('opens for a send, and the send leaves the record as it was', async () => {
      const { manager, adapter, store } = createManager();
      const secretKey = new Uint8Array(randomBytes(64));
      const legacy = legacyRecord(AGENT, secretKey);
      await store.saveWallet({ ...legacy });

      const tx = await send(manager);

      expect(tx.status).toBe('confirmed');
      expect(Buffer.from(signedWith(adapter))).toEqual(Buffer.from(secretKey));
      expect(await store.getWallet(AGENT, 'solana')).toEqual(legacy);
    });

    it('is sealed as a v1 text by resealWallet, bound to its record, and still signs', async () => {
      const { manager, adapter, store } = createManager();
      const secretKey = new Uint8Array(randomBytes(64));
      const legacy = legacyRecord(AGENT, secretKey);
      await store.saveWallet({ ...legacy });

      expect(await manager.resealWallet(AGENT, 'solana')).toBe(true);

      const stored = await store.getWallet(AGENT, 'solana');
      expect(stored.encryptedKey).toMatch(SEALED);
      expect(stored).toEqual({ ...legacy, encryptedKey: stored.encryptedKey });

      // The key id is the documented fingerprint of the derived key, and the record's id is the documented context.
      const key = walletKey(SECRET, stored.keyDerivationSalt);
      const fingerprint = createHmac('sha256', key).update('agentos-seal-key-id').digest('hex').slice(0, 16);
      expect(stored.encryptedKey.split('.')[1]).toBe(fingerprint);
      const opened = openSecret(stored.encryptedKey, [{ id: fingerprint, key }], JSON.stringify(['wallet', stored.id]));
      expect(Buffer.from(opened)).toEqual(Buffer.from(secretKey));

      await send(manager);
      expect(Buffer.from(signedWith(adapter))).toEqual(Buffer.from(secretKey));

      // Already in the current form: nothing more to write.
      expect(await manager.resealWallet(AGENT, 'solana')).toBe(false);
      expect((await store.getWallet(AGENT, 'solana')).encryptedKey).toBe(stored.encryptedKey);
    });

    it('opens under an earlier master secret, and is resealed under the current one', async () => {
      const store = createStore();
      const secretKey = new Uint8Array(randomBytes(64));
      await store.saveWallet(legacyRecord(AGENT, secretKey, SECRET));
      const turned = createManager({ masterSecret: NEXT_SECRET, previousMasterSecrets: [SECRET], store });

      await send(turned.manager);
      expect(Buffer.from(signedWith(turned.adapter))).toEqual(Buffer.from(secretKey));

      expect(await turned.manager.resealWallet(AGENT, 'solana')).toBe(true);

      const current = createManager({ masterSecret: NEXT_SECRET, store });
      await send(current.manager);
      expect(Buffer.from(signedWith(current.adapter))).toEqual(Buffer.from(secretKey));
    });

    it('is refused when it does not authenticate or is too short, before anything is signed or recorded', async () => {
      const { manager, adapter, store } = createManager();
      const legacy = legacyRecord(AGENT, new Uint8Array(randomBytes(64)));

      await store.saveWallet({ ...legacy, encryptedKey: tamper(legacy.encryptedKey, 0) });
      await expect(send(manager)).rejects.toMatchObject({ name: 'WalletKeyError', reason: 'tampered' });

      await store.saveWallet({ ...legacy, encryptedKey: 'AAAA' });
      await expect(send(manager)).rejects.toMatchObject({ name: 'WalletKeyError', reason: 'format' });

      expect(adapter.signTransfer).not.toHaveBeenCalled();
      expect(store.txs.size).toBe(0);
    });
  });

  describe('a key the wallet seals', () => {
    it('is a v1 text that names the key id and binds the record, and a send signs with it', async () => {
      const { manager, adapter, store } = createManager();

      const record = await manager.createWallet(AGENT, 'solana');

      expect(record.encryptedKey).toMatch(SEALED);
      const key = walletKey(SECRET, record.keyDerivationSalt);
      const fingerprint = createHmac('sha256', key).update('agentos-seal-key-id').digest('hex').slice(0, 16);
      expect(record.encryptedKey.split('.')[1]).toBe(fingerprint);
      const generated = (await (adapter.generateKeypair as any).mock.results[0].value).secretKey;
      const opened = openSecret(record.encryptedKey, [{ id: fingerprint, key }], JSON.stringify(['wallet', record.id]));
      expect(Buffer.from(opened)).toEqual(Buffer.from(generated));

      await send(manager);
      expect(Buffer.from(signedWith(adapter))).toEqual(Buffer.from(generated));
      expect(await manager.resealWallet(AGENT, 'solana')).toBe(false);
      expect((await store.getWallet(AGENT, 'solana')).encryptedKey).toBe(record.encryptedKey);
    });

    it('is refused when tampered, with the sealed text\'s own reason, before anything is signed or recorded', async () => {
      const { manager, adapter, store } = createManager();
      const record = await manager.createWallet(AGENT, 'solana');

      await store.saveWallet({ ...record, encryptedKey: tamper(record.encryptedKey) });
      const refused = send(manager);
      await expect(refused).rejects.toBeInstanceOf(WalletKeyError);
      await expect(refused).rejects.toMatchObject({ reason: 'tampered' });

      await store.saveWallet({ ...record, encryptedKey: 'v1.two-parts-only' });
      await expect(send(manager)).rejects.toMatchObject({ name: 'WalletKeyError', reason: 'format' });

      // A manager whose master secret derives another key holds no key with the id the text names. The answer is the
      // sealed text's own reason: a reader that tried the legacy path after it would answer `tampered` here.
      await store.saveWallet(record);
      const stranger = createManager({ masterSecret: NEXT_SECRET, store, adapter });
      await expect(send(stranger.manager)).rejects.toMatchObject({ name: 'WalletKeyError', reason: 'key' });

      expect(adapter.signTransfer).not.toHaveBeenCalled();
      expect(store.txs.size).toBe(0);
    });

    it('does not open in another record, even with its salt beside it', async () => {
      const { manager, adapter, store } = createManager();
      const mine = await manager.createWallet(AGENT, 'solana');
      const theirs = await manager.createWallet(OTHER_AGENT, 'solana');

      await store.saveWallet({ ...theirs, encryptedKey: mine.encryptedKey, keyDerivationSalt: mine.keyDerivationSalt });

      await expect(send(manager, OTHER_AGENT)).rejects.toMatchObject({ name: 'WalletKeyError', reason: 'tampered' });
      expect(adapter.signTransfer).not.toHaveBeenCalled();

      await send(manager, AGENT);
      const generated = (await (adapter.generateKeypair as any).mock.results[0].value).secretKey;
      expect(Buffer.from(signedWith(adapter))).toEqual(Buffer.from(generated));
    });

    it('opens under the first master secret after a turnover, and resealWallet seals it under the second', async () => {
      const store = createStore();
      const first = createManager({ masterSecret: SECRET, store });
      const record = await first.manager.createWallet(AGENT, 'solana');
      const generated = (await (first.adapter.generateKeypair as any).mock.results[0].value).secretKey;
      const firstId = record.encryptedKey.split('.')[1];

      // The second secret alone names no key the text knows.
      const alone = createManager({ masterSecret: NEXT_SECRET, store });
      await expect(send(alone.manager)).rejects.toMatchObject({ name: 'WalletKeyError', reason: 'key' });

      // With the first secret kept as an earlier one, the key opens while the second secret is current.
      const turned = createManager({ masterSecret: NEXT_SECRET, previousMasterSecrets: [SECRET], store });
      await send(turned.manager);
      expect(Buffer.from(signedWith(turned.adapter))).toEqual(Buffer.from(generated));
      expect((await store.getWallet(AGENT, 'solana')).encryptedKey.split('.')[1]).toBe(firstId);

      expect(await turned.manager.resealWallet(AGENT, 'solana')).toBe(true);
      const resealed = await store.getWallet(AGENT, 'solana');
      const secondId = resealed.encryptedKey.split('.')[1];
      expect(secondId).toMatch(/^[0-9a-f]{16}$/);
      expect(secondId).not.toBe(firstId);
      expect(resealed.id).toBe(record.id);
      expect(resealed.keyDerivationSalt).toBe(record.keyDerivationSalt);

      // The first secret is no longer needed.
      await send(alone.manager);
      expect(Buffer.from(signedWith(alone.adapter))).toEqual(Buffer.from(generated));
    });
  });

  describe('a store that does not keep the sealed key', () => {
    it('gets the earlier record back from resealWallet when it shortens the sealed text', async () => {
      const store = createStore();
      const secretKey = new Uint8Array(randomBytes(64));
      const legacy = legacyRecord(AGENT, secretKey);
      await store.saveWallet({ ...legacy });
      const keep = store.saveWallet;
      // A column that fits the earlier value and cuts the longer sealed text.
      store.saveWallet = async (record: AgentWalletRecord) => keep({ ...record, encryptedKey: record.encryptedKey.slice(0, legacy.encryptedKey.length) });
      const { manager, adapter } = createManager({ store });

      const resealed = manager.resealWallet(AGENT, 'solana');
      await expect(resealed).rejects.toBeInstanceOf(WalletKeyError);
      await expect(resealed).rejects.toThrow('the earlier sealed key was written back');

      expect(await store.getWallet(AGENT, 'solana')).toEqual(legacy);
      await send(manager);
      expect(Buffer.from(signedWith(adapter))).toEqual(Buffer.from(secretKey));
    });

    it('keeps the earlier record when it refuses the write', async () => {
      const store = createStore();
      const secretKey = new Uint8Array(randomBytes(64));
      const legacy = legacyRecord(AGENT, secretKey);
      await store.saveWallet({ ...legacy });
      store.saveWallet = async () => {
        throw new Error('the wallet table is read-only');
      };
      const { manager, adapter } = createManager({ store });

      await expect(manager.resealWallet(AGENT, 'solana')).rejects.toThrow('the wallet table is read-only');

      expect(await store.getWallet(AGENT, 'solana')).toEqual(legacy);
      await send(manager);
      expect(Buffer.from(signedWith(adapter))).toEqual(Buffer.from(secretKey));
    });

    it('is told by createWallet when the record it answers does not open', async () => {
      const store = createStore();
      const keep = store.saveWallet;
      // A store that assigns its own id: the sealed key is bound to the id the record was sealed with.
      store.saveWallet = async (record: AgentWalletRecord) => keep({ ...record, id: 'id-the-store-assigned' });
      const { manager } = createManager({ store });

      const created = manager.createWallet(AGENT, 'solana');
      await expect(created).rejects.toBeInstanceOf(WalletKeyError);
      await expect(created).rejects.toThrow('do not fund this wallet');
    });

    it('is told by createWallet when the store answers no record after the save', async () => {
      const store = createStore();
      // A store that acknowledges the write and keeps nothing.
      store.saveWallet = async () => {};
      const { manager } = createManager({ store });

      const created = manager.createWallet(AGENT, 'solana');
      await expect(created).rejects.toMatchObject({ name: 'WalletKeyError', reason: 'format' });
      await expect(created).rejects.toThrow('do not fund this wallet');
    });

    it('has the record createWallet could not read back removed by a store that can delete, so a retry creates the wallet', async () => {
      const store = createStore();
      const keep = store.saveWallet;
      let assignOwnId = true;
      store.saveWallet = async (record: AgentWalletRecord) => keep(assignOwnId ? { ...record, id: 'id-the-store-assigned' } : record);
      const deleted: string[] = [];
      (store as any).deleteWallet = async (agentId: string, chain: ChainId) => {
        deleted.push(`${agentId}:${chain}`);
        store.wallets.delete(`${agentId}:${chain}`);
      };
      const { manager, adapter } = createManager({ store });

      await expect(manager.createWallet(AGENT, 'solana')).rejects.toThrow('do not fund this wallet');
      expect(deleted).toEqual([`${AGENT}:solana`]);
      expect(await manager.getWallet(AGENT, 'solana')).toBeNull();

      assignOwnId = false;
      const record = await manager.createWallet(AGENT, 'solana');
      expect(record.encryptedKey).toMatch(SEALED);
      await send(manager);
      const generated = (await (adapter.generateKeypair as any).mock.results[1].value).secretKey;
      expect(Buffer.from(signedWith(adapter))).toEqual(Buffer.from(generated));
    });

    it('gets an error from resealWallet when it acknowledges the write and keeps the earlier record', async () => {
      const store = createStore();
      const secretKey = new Uint8Array(randomBytes(64));
      const legacy = legacyRecord(AGENT, secretKey, SECRET);
      await store.saveWallet({ ...legacy });
      const keep = store.saveWallet;
      // An insert that ignores a row that exists: every write after the first leaves the record as it was.
      store.saveWallet = async (record: AgentWalletRecord) => {
        if (!store.wallets.has(`${record.agentId}:${record.chain}`)) await keep(record);
      };
      const turned = createManager({ masterSecret: NEXT_SECRET, previousMasterSecrets: [SECRET], store });

      const resealed = turned.manager.resealWallet(AGENT, 'solana');
      await expect(resealed).rejects.toMatchObject({ name: 'WalletKeyError', reason: 'tampered' });
      await expect(resealed).rejects.toThrow('the earlier sealed key was written back');

      // The record still needs the earlier secret, and the error said so instead of reporting the turnover done.
      expect(await store.getWallet(AGENT, 'solana')).toEqual(legacy);
      const current = createManager({ masterSecret: NEXT_SECRET, store });
      await expect(send(current.manager)).rejects.toMatchObject({ name: 'WalletKeyError' });
    });

    it('keeps a finished reseal when an overlapping reseal through the same manager fails', async () => {
      const store = createStore();
      const secretKey = new Uint8Array(randomBytes(64));
      await store.saveWallet(legacyRecord(AGENT, secretKey, SECRET));
      const read = store.getWallet;
      const keep = store.saveWallet;
      // The read that follows the first sealed write waits for `release`, then fails. Every other read answers.
      let holdNextRead = false;
      let heldOnce = false;
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      store.saveWallet = async (record: AgentWalletRecord) => {
        await keep(record);
        if (!heldOnce && record.encryptedKey.startsWith('v1.')) {
          heldOnce = true;
          holdNextRead = true;
        }
      };
      store.getWallet = async (agentId: string, chain: ChainId) => {
        if (holdNextRead) {
          holdNextRead = false;
          await gate;
          throw new Error('the wallet table did not answer');
        }
        return read(agentId, chain);
      };
      const turned = createManager({ masterSecret: NEXT_SECRET, previousMasterSecrets: [SECRET], store });

      const first = turned.manager.resealWallet(AGENT, 'solana');
      const second = turned.manager.resealWallet(AGENT, 'solana');
      // Released after every step that does not wait on the gate has run.
      setTimeout(release, 0);
      const [firstResult, secondResult] = await Promise.allSettled([first, second]);

      expect(firstResult.status).toBe('rejected');
      expect(secondResult).toEqual({ status: 'fulfilled', value: true });
      // The wallet opens with the current secret alone: the failed reseal did not write the earlier record over the
      // finished one.
      const stored = await read(AGENT, 'solana');
      expect(stored.encryptedKey).toMatch(SEALED);
      const current = createManager({ masterSecret: NEXT_SECRET, store: { ...store, getWallet: read } });
      await send(current.manager);
      expect(Buffer.from(signedWith(current.adapter))).toEqual(Buffer.from(secretKey));
    });

    it('creates one wallet when two createWallet calls for one agent and chain overlap through the same manager', async () => {
      const store = createStore();
      const adapter = createAdapter();
      const generate = adapter.generateKeypair as any;
      const first = { publicKey: 'solana-address-first-call', secretKey: new Uint8Array(randomBytes(64)) };
      const second = { publicKey: 'solana-address-second-call', secretKey: new Uint8Array(randomBytes(64)) };
      // The second key pair arrives only after the first call has handed out its address.
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      generate.mockImplementationOnce(async () => first);
      generate.mockImplementationOnce(async () => {
        await gate;
        return second;
      });
      const { manager } = createManager({ store, adapter });

      const one = manager.createWallet(AGENT, 'solana');
      const two = manager.createWallet(AGENT, 'solana');
      // Released after every step that does not wait on the gate has run.
      setTimeout(release, 0);
      const [oneResult, twoResult] = await Promise.allSettled([one, two]);

      expect(oneResult).toMatchObject({ status: 'fulfilled', value: { address: first.publicKey } });
      expect(twoResult.status).toBe('rejected');
      expect(String(twoResult.reason.message)).toContain('already has a solana wallet');
      // The address the first call handed out is the one stored, and its key signs.
      const stored = await store.getWallet(AGENT, 'solana');
      expect(stored.address).toBe(first.publicKey);
      expect(stored.id).toBe(oneResult.value.id);
      await send(manager);
      expect(Buffer.from(signedWith(adapter))).toEqual(Buffer.from(first.secretKey));
    });

    it('leaves a different wallet in place when resealWallet reads one back', async () => {
      const store = createStore();
      const secretKey = new Uint8Array(randomBytes(64));
      const legacy = legacyRecord(AGENT, secretKey, SECRET);
      await store.saveWallet({ ...legacy });
      const keep = store.saveWallet;
      const other = { ...legacyRecord(AGENT, new Uint8Array(randomBytes(64)), SECRET), id: 'wallet-another-writer-saved', address: 'solana-address-another-writer-saved' };
      // Another writer replaces the record between the reseal's write and its read-back.
      store.saveWallet = async (record: AgentWalletRecord) => {
        await keep(record);
        if (record.encryptedKey.startsWith('v1.')) await keep(other);
      };
      const turned = createManager({ masterSecret: NEXT_SECRET, previousMasterSecrets: [SECRET], store });

      await expect(turned.manager.resealWallet(AGENT, 'solana')).rejects.toMatchObject({ name: 'WalletKeyError' });

      expect(await store.getWallet(AGENT, 'solana')).toEqual(other);
    });

    it('keeps the read-back failure as the cause when writing the earlier record back fails too', async () => {
      const store = createStore();
      const secretKey = new Uint8Array(randomBytes(64));
      await store.saveWallet(legacyRecord(AGENT, secretKey, SECRET));
      const read = store.getWallet;
      const keep = store.saveWallet;
      const readFailure = new Error('the wallet table did not answer');
      let writes = 0;
      store.saveWallet = async (record: AgentWalletRecord) => {
        writes += 1;
        if (writes > 1) throw new Error('the wallet table is read-only');
        await keep(record);
      };
      let reads = 0;
      store.getWallet = async (agentId: string, chain: ChainId) => {
        reads += 1;
        if (reads > 1) throw readFailure;
        return read(agentId, chain);
      };
      const turned = createManager({ masterSecret: NEXT_SECRET, previousMasterSecrets: [SECRET], store });

      const err = await turned.manager.resealWallet(AGENT, 'solana').then(
        () => undefined,
        (failure: unknown) => failure as Error,
      );

      expect(err).toBeInstanceOf(Error);
      expect(err.message).toContain('writing the earlier sealed key back failed');
      expect(err.cause).toBe(readFailure);
      expect(err.message).not.toContain(SECRET);
      expect(err.message).not.toContain(NEXT_SECRET);
    });
  });

  describe('errors', () => {
    it('reach the send tool\'s result with the reason and without the private key or the master secret', async () => {
      const { manager, adapter, store } = createManager();
      const record = await manager.createWallet(AGENT, 'solana');
      const generated = (await (adapter.generateKeypair as any).mock.results[0].value).secretKey;
      await store.saveWallet({ ...record, encryptedKey: tamper(record.encryptedKey) });

      const result = await createSendCryptoTool(manager).execute(
        { to: 'destination-address', amount: '0.5', chain: 'solana' },
        { gmiId: AGENT, personaId: 'persona-1', userContext: { userId: 'user-1' } } as any,
      );

      expect(result.success).toBe(false);
      expect(result.error).toBe("wallet: the wallet's sealed key did not open (tampered)");
      expect(result.error).not.toContain(SECRET);
      expect(result.error).not.toContain(Buffer.from(generated).toString('hex'));
      expect(result.error).not.toContain(Buffer.from(generated).toString('base64'));
      expect(adapter.signTransfer).not.toHaveBeenCalled();
    });
  });
});
