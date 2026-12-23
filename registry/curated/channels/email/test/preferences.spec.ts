/**
 * The suppression record and the recipient capability on real databases through `@framers/sql-storage-adapter`: SQLite
 * through sql.js, in memory, always, and PostgreSQL when `AGENTOS_TEST_POSTGRES_URL` names a server, as CI's build job
 * does. Each run makes its tables under prefixes of its own and drops them at the end.
 */
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPostgresAdapter, createSqlJsAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import {
  DEFAULT_SUPPRESSION_SCOPE,
  SqlRecipientCapability,
  SqlSuppressionStore,
  emailPreferencesDdl,
  recipientCapabilityDdl,
  suppressionStoreDdl,
  type EmailPreferencesDb,
} from '../src/index';

const postgresUrl = process.env.AGENTOS_TEST_POSTGRES_URL;
if (process.env.CI && !postgresUrl) throw new Error('email_preferences_database_required');

/**
 * One database as two hosts reach it: on PostgreSQL each through a pool of its own; sql.js keeps its database in the
 * memory of one handle, so there both are that handle.
 */
interface Handles {
  db: StorageAdapter;
  peer: StorageAdapter;
  close(): Promise<void>;
}

/**
 * A backend: its name, whether it keeps the table names beginning `sqlite_` for itself and refuses to create one, as
 * SQLite does and PostgreSQL does not, and how to open it.
 */
const backends: Array<{ name: string; keepsSqliteNames: boolean; open(): Promise<Handles> }> = [
  {
    name: 'SQLite through sql.js',
    keepsSqliteNames: true,
    async open() {
      const db = createSqlJsAdapter();
      await db.open();
      return { db, peer: db, close: () => db.close() };
    },
  },
];
if (postgresUrl) {
  backends.push({
    name: 'PostgreSQL',
    keepsSqliteNames: false,
    async open() {
      const db = createPostgresAdapter({ connectionString: postgresUrl, max: 4 });
      const peer = createPostgresAdapter({ connectionString: postgresUrl, max: 4 });
      await db.open();
      await peer.open();
      return {
        db,
        peer,
        close: async () => {
          await db.close();
          await peer.close();
        },
      };
    },
  });
}

/** A prefix no other run uses: `ep_` and twelve hexadecimal characters. */
function freshPrefix(): string {
  return `ep_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

/** How a host names an address to the store: the SHA-256 of the address lower-cased, in hex. */
function hashOf(address: string): string {
  return createHash('sha256').update(address.toLowerCase()).digest('hex');
}

/** The host's key, and another host's. */
const KEY = Buffer.alloc(32, 7);
const OTHER_KEY = Buffer.alloc(32, 9);

/**
 * What a handle's `run` may answer in place of a count of the rows it wrote: nothing, the object the adapter's
 * Capacitor handle answered before 0.6.14 (`{ changes: { changes, lastId } }`), text, NaN and a negative number.
 */
const NOT_A_COUNT: Array<{ name: string; answer(changes: number): unknown }> = [
  { name: 'nothing', answer: () => undefined },
  { name: 'an object', answer: (changes) => ({ changes, lastId: 0 }) },
  { name: 'text', answer: (changes) => String(changes) },
  { name: 'NaN', answer: () => Number.NaN },
  { name: '-1', answer: () => -1 },
];

/** The database through a handle whose `run` runs each statement and answers `changes` as `answer` gives it. */
function answering(db: StorageAdapter, answer: (changes: number) => unknown): EmailPreferencesDb {
  return {
    run: async (sql: string, params?: unknown[]) => {
      const changes = answer((await db.run(sql, params)).changes);
      return (changes === undefined ? {} : { changes }) as { changes?: number };
    },
    get: <T>(sql: string, params?: unknown[]) => db.get<T>(sql, params),
  };
}

describe.each(backends)('the preference stores on $name', ({ open, keepsSqliteNames }) => {
  let handles: Handles;
  /** Tables made by the two DDL functions one by one. */
  const first = freshPrefix();
  /** Tables made by the DDL of both: a second host on the same database. */
  const second = freshPrefix();
  /** A prefix that begins like SQLite's own table names without being one of them. */
  const nearMiss = `sqlite${freshPrefix().slice(3)}`;
  /** A prefix whose tables would begin `sqlite_`, the names SQLite keeps for itself. */
  const sqliteOwn = `sqlite_${freshPrefix().slice(3)}`;

  beforeAll(async () => {
    handles = await open();
    await handles.db.exec(suppressionStoreDdl(first));
    await handles.db.exec(recipientCapabilityDdl(first));
    await handles.db.exec(emailPreferencesDdl(second));
  });

  afterAll(async () => {
    if (!handles) return;
    for (const prefix of keepsSqliteNames ? [first, second, nearMiss] : [first, second, nearMiss, sqliteOwn]) {
      await handles.db.exec(`DROP TABLE IF EXISTS ${prefix}_suppressions`);
      await handles.db.exec(`DROP TABLE IF EXISTS ${prefix}_capabilities`);
    }
    await handles.close();
  });

  describe('the suppression record', () => {
    it('keeps one row for an address suppressed twice, as the first suppression wrote it', async () => {
      const store = new SqlSuppressionStore(handles.db, first);
      const hash = hashOf('Bounced@Example.com');
      expect(await store.suppress('mail', hash, 'bounce', '2026-10-15')).toBe(true);
      expect(await store.suppress('mail', hash, 'complaint', '2026-10-16')).toBe(false);
      expect(
        await handles.db.all(
          `SELECT scope, address_hash, reason, suppressed_on FROM ${first}_suppressions WHERE address_hash = ?`,
          [hash],
        ),
      ).toEqual([{ scope: 'mail', address_hash: hash, reason: 'bounce', suppressed_on: '2026-10-15' }]);
    });

    it('answers for the scope asked about, and keeps a row for each scope an address is suppressed in', async () => {
      const store = new SqlSuppressionStore(handles.db, first);
      const hash = hashOf('scoped@example.com');
      expect(await store.isSuppressed(DEFAULT_SUPPRESSION_SCOPE, hash)).toBe(false);
      expect(await store.suppress(DEFAULT_SUPPRESSION_SCOPE, hash, 'complaint', '2026-10-15')).toBe(true);
      expect(await store.isSuppressed(DEFAULT_SUPPRESSION_SCOPE, hash)).toBe(true);
      expect(await store.isSuppressed('announcements', hash)).toBe(false);
      expect(await store.isSuppressed(DEFAULT_SUPPRESSION_SCOPE, hashOf('someone-else@example.com'))).toBe(false);
      expect(await store.suppress('announcements', hash, 'manual', '2026-10-17')).toBe(true);
      expect(await store.isSuppressed('announcements', hash)).toBe(true);
      expect(
        await handles.db.all(`SELECT scope FROM ${first}_suppressions WHERE address_hash = ? ORDER BY scope`, [hash]),
      ).toEqual([{ scope: 'announcements' }, { scope: DEFAULT_SUPPRESSION_SCOPE }]);
    });

    it('keeps the record of the provider refusing an address on its own list', async () => {
      const store = new SqlSuppressionStore(handles.db, first);
      const hash = hashOf('listed@example.com');
      expect(await store.suppress('mail', hash, 'suppressed', '2026-10-15')).toBe(true);
      expect(await store.isSuppressed('mail', hash)).toBe(true);
    });

    it('records one row when two hosts suppress the same address at once', async () => {
      const hash = hashOf('raced@example.com');
      const written = await Promise.all([
        new SqlSuppressionStore(handles.db, first).suppress('mail', hash, 'bounce', '2026-10-15'),
        new SqlSuppressionStore(handles.peer, first).suppress('mail', hash, 'complaint', '2026-10-15'),
      ]);
      expect(written.filter((wrote) => wrote)).toHaveLength(1);
      expect(await handles.db.all(`SELECT reason FROM ${first}_suppressions WHERE address_hash = ?`, [hash])).toHaveLength(1);
    });

    it('keeps two hosts apart by their prefixes on one database', async () => {
      const ours = new SqlSuppressionStore(handles.db, first);
      const theirs = new SqlSuppressionStore(handles.db, second);
      const hash = hashOf('two-hosts@example.com');
      expect(await ours.suppress('mail', hash, 'bounce', '2026-10-15')).toBe(true);
      expect(await theirs.isSuppressed('mail', hash)).toBe(false);
      expect(await handles.db.get(`SELECT address_hash FROM ${second}_suppressions WHERE address_hash = ?`, [hash])).toBeNull();
      expect(await theirs.suppress('mail', hash, 'manual', '2026-10-16')).toBe(true);
      expect(await theirs.isSuppressed('mail', hash)).toBe(true);
    });

    it('holds the hash and never the address, and refuses an address given in place of its hash', async () => {
      const store = new SqlSuppressionStore(handles.db, first);
      await store.suppress('mail', hashOf('held@example.com'), 'bounce', '2026-10-15');
      await expect(store.suppress('mail', 'reader@example.com', 'bounce', '2026-10-15')).rejects.toThrow(TypeError);
      await expect(store.isSuppressed('mail', 'held@example.com')).rejects.toThrow(TypeError);
      const rows = await handles.db.all(`SELECT * FROM ${first}_suppressions`);
      expect(rows.length).toBeGreaterThan(0);
      expect(JSON.stringify(rows)).not.toMatch(/@|example\.com/);
    });

    it('runs its DDL again without an error and keeps the rows', async () => {
      const store = new SqlSuppressionStore(handles.db, second);
      const hash = hashOf('kept@example.com');
      await store.suppress('mail', hash, 'complaint', '2026-10-15');
      await handles.db.exec(emailPreferencesDdl(second));
      await handles.db.exec(suppressionStoreDdl(second));
      expect(await store.isSuppressed('mail', hash)).toBe(true);
    });

    it('makes its tables and works under a prefix that only begins like the names SQLite keeps for itself', async () => {
      expect(nearMiss).toMatch(/^sqlite[0-9a-f]{12}$/);
      await handles.db.exec(emailPreferencesDdl(nearMiss));
      const store = new SqlSuppressionStore(handles.db, nearMiss);
      const hash = hashOf('near-miss@example.com');
      expect(await store.suppress('mail', hash, 'bounce', '2026-10-15')).toBe(true);
      expect(await store.isSuppressed('mail', hash)).toBe(true);
      const capability = new SqlRecipientCapability(handles.db, nearMiss);
      const token = await capability.issue('account-20', 'minutes', 'message-22', KEY);
      expect(await capability.find(token)).toEqual({ recipient: 'account-20', scope: 'minutes' });
    });

    it('takes a prefix whose tables begin sqlite_, which PostgreSQL makes and SQLite itself refuses to make', async () => {
      // 0.4.3 refused such a prefix before any statement, so a PostgreSQL host whose tables were made under one, as
      // 0.4.2 made them, failed at start on a patch release. Only SQLite keeps those names, and its CREATE TABLE says so.
      const ddl = emailPreferencesDdl(sqliteOwn);
      const store = new SqlSuppressionStore(handles.db, sqliteOwn);
      const capability = new SqlRecipientCapability(handles.db, sqliteOwn);
      const hash = hashOf('sqlite-own@example.com');
      const expected = createHmac('sha256', KEY).update('message-24').digest('base64url');
      if (keepsSqliteNames) {
        // Nothing passes in silence there: the DDL fails, and so does every call of a store on the prefix.
        await expect(handles.db.exec(ddl)).rejects.toThrow(/reserved for internal use/);
        await expect(store.isSuppressed('mail', hash)).rejects.toThrow(/no such table/);
        await expect(capability.find(expected)).rejects.toThrow(/no such table/);
        return;
      }
      await handles.db.exec(ddl);
      expect(await store.suppress('mail', hash, 'bounce', '2026-10-17')).toBe(true);
      expect(await store.isSuppressed('mail', hash)).toBe(true);
      const token = await capability.issue('account-21', 'minutes', 'message-24', KEY);
      expect(token).toBe(expected);
      expect(await capability.find(token)).toEqual({ recipient: 'account-21', scope: 'minutes' });
      expect(await capability.revoke('account-21')).toBe(1);
      expect(await capability.find(token)).toBeNull();
    });

    it('lifts an address from the one scope asked, and keeps it in every other scope and every other address in that one', async () => {
      const store = new SqlSuppressionStore(handles.db, first);
      const hash = hashOf('lifted@example.com');
      const other = hashOf('still-stopped@example.com');
      expect(await store.suppress('list:order:1042', hash, 'manual', '2026-12-01')).toBe(true);
      expect(await store.suppress('list:order:1043', hash, 'manual', '2026-12-01')).toBe(true);
      expect(await store.suppress(DEFAULT_SUPPRESSION_SCOPE, hash, 'bounce', '2026-12-01')).toBe(true);
      expect(await store.suppress('list:order:1042', other, 'manual', '2026-12-01')).toBe(true);

      expect(await store.lift('list:order:1042', hash)).toBe(true);
      expect(await store.isSuppressed('list:order:1042', hash)).toBe(false);
      expect(await store.isSuppressed('list:order:1043', hash)).toBe(true);
      expect(await store.isSuppressed(DEFAULT_SUPPRESSION_SCOPE, hash)).toBe(true);
      expect(await store.isSuppressed('list:order:1042', other)).toBe(true);
      // A second lift, and a lift of a scope that never held the address, remove nothing.
      expect(await store.lift('list:order:1042', hash)).toBe(false);
      expect(await store.lift('list:never-held', hash)).toBe(false);

      // A lifted address is recorded again by the next suppression, with that suppression's reason and day.
      expect(await store.suppress('list:order:1042', hash, 'manual', '2026-12-02')).toBe(true);
      const held = await handles.db.all<{ scope: string; reason: string; suppressed_on: string }>(
        `SELECT scope, reason, suppressed_on FROM ${first}_suppressions WHERE address_hash = ?`,
        [hash],
      );
      expect([...held].sort((a, b) => (a.scope < b.scope ? -1 : 1))).toEqual([
        { scope: 'list:order:1042', reason: 'manual', suppressed_on: '2026-12-02' },
        { scope: 'list:order:1043', reason: 'manual', suppressed_on: '2026-12-01' },
        { scope: DEFAULT_SUPPRESSION_SCOPE, reason: 'bounce', suppressed_on: '2026-12-01' },
      ]);
    });

    it("lifts through another host's pool on the same database, from the table of its own prefix alone", async () => {
      const ours = new SqlSuppressionStore(handles.db, first);
      const theirs = new SqlSuppressionStore(handles.peer, second);
      const hash = hashOf('two-hosts-lift@example.com');
      expect(await ours.suppress('list:order:1042', hash, 'manual', '2026-12-01')).toBe(true);
      expect(await theirs.suppress('list:order:1042', hash, 'manual', '2026-12-01')).toBe(true);
      expect(await new SqlSuppressionStore(handles.peer, first).lift('list:order:1042', hash)).toBe(true);
      expect(await ours.isSuppressed('list:order:1042', hash)).toBe(false);
      expect(await theirs.isSuppressed('list:order:1042', hash)).toBe(true);
    });

    it.each(NOT_A_COUNT)('lifts through a handle whose run answers $name for changes, and answers false for the call that lifted', async ({ name, answer }) => {
      const hash = hashOf(`quiet-lift-${name}@example.com`);
      expect(await new SqlSuppressionStore(handles.db, first).suppress('list:order:1042', hash, 'manual', '2026-12-01')).toBe(true);
      const store = new SqlSuppressionStore(answering(handles.db, answer), first);
      expect(await store.lift('list:order:1042', hash)).toBe(false);
      expect(await store.isSuppressed('list:order:1042', hash)).toBe(false);
    });

    it.each(NOT_A_COUNT)(
      'records through a handle whose run answers $name for changes, and answers false for the call that recorded',
      async ({ name, answer }) => {
        const store = new SqlSuppressionStore(answering(handles.db, answer), first);
        const hash = hashOf(`quiet-${name}@example.com`);
        expect(await store.suppress('mail', hash, 'bounce', '2026-10-15')).toBe(false);
        expect(await store.isSuppressed('mail', hash)).toBe(true);
        expect(await store.suppress('mail', hash, 'complaint', '2026-10-16')).toBe(false);
        expect(await handles.db.all(`SELECT reason FROM ${first}_suppressions WHERE address_hash = ?`, [hash])).toEqual([
          { reason: 'bounce' },
        ]);
      },
    );
  });

  describe('the recipient capability', () => {
    it('finds the recipient and the scope a token was issued for', async () => {
      const capability = new SqlRecipientCapability(handles.db, first);
      const token = await capability.issue('account-1', 'minutes', 'message-1', KEY);
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(await capability.find(token)).toEqual({ recipient: 'account-1', scope: 'minutes' });
    });

    it('draws one token from one nonce under one key, so a retried message carries the token it first carried', async () => {
      const capability = new SqlRecipientCapability(handles.db, first);
      const token = await capability.issue('account-2', 'minutes', 'message-2', KEY);
      expect(token).toBe(createHmac('sha256', KEY).update('message-2').digest('base64url'));
      expect(await capability.issue('account-2', 'minutes', 'message-2', KEY)).toBe(token);
      expect(await handles.db.all(`SELECT scope FROM ${first}_capabilities WHERE recipient = ?`, ['account-2'])).toHaveLength(1);
      expect(await capability.issue('account-2', 'minutes', 'message-3', KEY)).not.toBe(token);
      expect(await capability.issue('account-2', 'minutes', 'message-2', OTHER_KEY)).not.toBe(token);
    });

    it('finds nothing for a tampered, cut, lengthened, malformed or unknown token', async () => {
      const capability = new SqlRecipientCapability(handles.db, first);
      const token = await capability.issue('account-3', 'sessions', 'message-4', KEY);
      const tampered = `${token.charAt(0) === 'A' ? 'B' : 'A'}${token.slice(1)}`;
      const unknown = createHmac('sha256', KEY).update('never-issued').digest('base64url');
      for (const candidate of [tampered, token.slice(0, 42), `${token}A`, `${token.slice(0, 42)}=`, `+${token.slice(1)}`, '', unknown]) {
        expect(await capability.find(candidate)).toBeNull();
      }
      expect(await capability.find(undefined as unknown as string)).toBeNull();
      expect(await capability.find(token)).toEqual({ recipient: 'account-3', scope: 'sessions' });
    });

    it("ends every token of a recipient on revoke, and no other recipient's", async () => {
      const capability = new SqlRecipientCapability(handles.db, first);
      const minutes = await capability.issue('account-4', 'minutes', 'message-5', KEY);
      const sessions = await capability.issue('account-4', 'sessions', 'message-6', KEY);
      const kept = await capability.issue('account-5', 'minutes', 'message-7', KEY);
      expect(await capability.revoke('account-4')).toBe(2);
      expect(await capability.find(minutes)).toBeNull();
      expect(await capability.find(sessions)).toBeNull();
      expect(await capability.find(kept)).toEqual({ recipient: 'account-5', scope: 'minutes' });
      expect(await capability.revoke('account-4')).toBe(0);
      const later = await capability.issue('account-4', 'minutes', 'message-8', KEY);
      expect(await capability.find(later)).toEqual({ recipient: 'account-4', scope: 'minutes' });
    });

    it('never issues a revoked nonce again, so an old link cannot come to name another recipient or scope', async () => {
      const capability = new SqlRecipientCapability(handles.db, first);
      const token = await capability.issue('account-11', 'minutes', 'message-14', KEY);
      expect(await capability.revoke('account-11')).toBe(1);
      await expect(capability.issue('account-12', 'minutes', 'message-14', KEY)).rejects.toThrow();
      await expect(capability.issue('account-11', 'sessions', 'message-14', KEY)).rejects.toThrow();
      await expect(capability.issue('account-11', 'minutes', 'message-14', KEY)).rejects.toThrow();
      expect(await capability.find(token)).toBeNull();
      expect(await handles.db.all(`SELECT recipient FROM ${first}_capabilities WHERE recipient = ?`, ['account-12'])).toEqual([]);
      const fresh = await capability.issue('account-11', 'minutes', 'message-15', KEY);
      expect(await capability.find(fresh)).toEqual({ recipient: 'account-11', scope: 'minutes' });
    });

    it('keeps the revoke of a token that another host is issuing at the same moment', async () => {
      const capability = new SqlRecipientCapability(handles.db, first);
      const peer = new SqlRecipientCapability(handles.peer, first);
      const token = await capability.issue('account-13', 'minutes', 'message-16', KEY);
      const [revoked, reissued] = await Promise.allSettled([
        peer.revoke('account-13'),
        capability.issue('account-13', 'minutes', 'message-16', KEY),
      ]);
      expect(revoked).toEqual({ status: 'fulfilled', value: 1 });
      expect(reissued.status === 'rejected' || (reissued.status === 'fulfilled' && reissued.value === token)).toBe(true);
      expect(await capability.find(token)).toBeNull();
    });

    it('ends the tokens on revoke when the clock answers no number, and keeps their rows', async () => {
      const capability = new SqlRecipientCapability(handles.db, first, { now: () => Number.NaN });
      const token = await capability.issue('account-14', 'minutes', 'message-17', KEY);
      expect(await capability.revoke('account-14')).toBe(1);
      expect(await capability.find(token)).toBeNull();
      expect(await capability.revoke('account-14')).toBe(0);
      const rows = await handles.db.all<{ revoked_at: unknown }>(
        `SELECT revoked_at FROM ${first}_capabilities WHERE recipient = ?`,
        ['account-14'],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]?.revoked_at).not.toBeNull();
    });

    it("refuses a name a text column cannot hold as given, so a revoke never ends another recipient's tokens", async () => {
      const capability = new SqlRecipientCapability(handles.db, first);
      // UTF-8 has no lone surrogates: node-postgres writes U+FFFD in their place, so on PostgreSQL this revoke ended it.
      const kept = await capability.issue('account-15�', 'minutes', 'message-18', KEY);
      await expect(capability.revoke('account-15\uD800')).rejects.toThrow(TypeError);
      expect(await capability.find(kept)).toEqual({ recipient: 'account-15�', scope: 'minutes' });
      for (const [recipient, scope, nonce] of [
        ['account-16\uD800', 'minutes', 'message-19'],
        ['account-16', 'minutes\u0000', 'message-19'],
        ['account-16', 'minutes', 'message-19\uDC00'],
      ]) {
        await expect(capability.issue(recipient, scope, nonce, KEY)).rejects.toThrow(TypeError);
      }
      expect(await handles.db.all(`SELECT recipient FROM ${first}_capabilities WHERE recipient = ?`, ['account-16'])).toEqual([]);
    });

    it('keeps a name with characters past U+FFFF as it was given', async () => {
      const capability = new SqlRecipientCapability(handles.db, first);
      const token = await capability.issue('account-17-\u{1F600}', 'minutes-\u{20000}', 'message-20-\u{1F600}', KEY);
      expect(await capability.find(token)).toEqual({ recipient: 'account-17-\u{1F600}', scope: 'minutes-\u{20000}' });
      expect(await capability.issue('account-17-\u{1F600}', 'minutes-\u{20000}', 'message-20-\u{1F600}', KEY)).toBe(token);
      expect(await capability.revoke('account-17-\u{1F600}')).toBe(1);
      expect(await capability.find(token)).toBeNull();
    });

    it('issues and finds a token under a key made in another realm, the token its bytes give here', async () => {
      const capability = new SqlRecipientCapability(handles.db, first);
      // KEY is 32 bytes of 7. A vm context's Uint8Array is no instance of this realm's Uint8Array.
      const foreign = runInNewContext('new Uint8Array(32).fill(7)') as Uint8Array;
      const token = await capability.issue('account-22', 'minutes', 'message-25', foreign);
      expect(token).toBe(createHmac('sha256', KEY).update('message-25').digest('base64url'));
      expect(await capability.issue('account-22', 'minutes', 'message-25', KEY)).toBe(token);
      expect(await capability.find(token)).toEqual({ recipient: 'account-22', scope: 'minutes' });
      expect(await capability.revoke('account-22')).toBe(1);
      expect(await capability.find(token)).toBeNull();
    });

    it('keeps the SHA-256 of each token beside its recipient and scope, and never the token', async () => {
      const capability = new SqlRecipientCapability(handles.db, first);
      const token = await capability.issue('account-6', 'imports', 'message-9', KEY);
      const rows = await handles.db.all<Record<string, unknown>>(
        `SELECT token_hash, recipient, scope, expires_at FROM ${first}_capabilities WHERE recipient = ?`,
        ['account-6'],
      );
      expect(rows).toEqual([
        { token_hash: createHash('sha256').update(token).digest('hex'), recipient: 'account-6', scope: 'imports', expires_at: null },
      ]);
      expect(JSON.stringify(await handles.db.all(`SELECT * FROM ${first}_capabilities`))).not.toContain(token);
    });

    it('refuses a nonce issued for one recipient and scope when another recipient or scope asks for it', async () => {
      const capability = new SqlRecipientCapability(handles.db, first);
      const token = await capability.issue('account-7', 'minutes', 'message-10', KEY);
      await expect(capability.issue('account-8', 'minutes', 'message-10', KEY)).rejects.toThrow();
      await expect(capability.issue('account-7', 'sessions', 'message-10', KEY)).rejects.toThrow();
      expect(await capability.find(token)).toEqual({ recipient: 'account-7', scope: 'minutes' });
      expect(await handles.db.all(`SELECT recipient FROM ${first}_capabilities WHERE recipient = ?`, ['account-8'])).toEqual([]);
    });

    it("keeps two hosts apart by their prefixes, and finds a token through another host's pool", async () => {
      const token = await new SqlRecipientCapability(handles.db, first).issue('account-9', 'minutes', 'message-11', KEY);
      expect(await new SqlRecipientCapability(handles.db, second).find(token)).toBeNull();
      expect(await new SqlRecipientCapability(handles.peer, first).find(token)).toEqual({ recipient: 'account-9', scope: 'minutes' });
    });

    it('draws the same token for one nonce under one key in two hosts, so hosts on one database keep keys of their own', async () => {
      const ours = new SqlRecipientCapability(handles.db, first);
      const theirs = new SqlRecipientCapability(handles.db, second);
      const token = await ours.issue('account-18', 'minutes', 'message-21', KEY);
      expect(await theirs.find(token)).toBeNull();
      // The prefix keeps the tables apart, not the tokens: under the same key the other host draws the same token,
      // and its find answers its own recipient for the link the first host sent.
      expect(await theirs.issue('account-19', 'minutes', 'message-21', KEY)).toBe(token);
      expect(await theirs.find(token)).toEqual({ recipient: 'account-19', scope: 'minutes' });
      expect(await ours.find(token)).toEqual({ recipient: 'account-18', scope: 'minutes' });
      // A key of its own, or a nonce no other host uses, gives the other host tokens of its own.
      const own = await theirs.issue('account-19', 'minutes', 'message-21', OTHER_KEY);
      const prefixed = await theirs.issue('account-19', 'minutes', `${second}:message-21`, KEY);
      for (const separate of [own, prefixed]) {
        expect(separate).not.toBe(token);
        expect(await ours.find(separate)).toBeNull();
        expect(await theirs.find(separate)).toEqual({ recipient: 'account-19', scope: 'minutes' });
      }
    });

    it.each(NOT_A_COUNT)(
      'issues, finds and revokes through a handle whose run answers $name for changes, and then revoke answers 0',
      async ({ name, answer }) => {
        const capability = new SqlRecipientCapability(answering(handles.db, answer), first);
        const recipient = `account-quiet-${name}`;
        const nonce = `message-quiet-${name}`;
        const token = await capability.issue(recipient, 'minutes', nonce, KEY);
        expect(await capability.issue(recipient, 'minutes', nonce, KEY)).toBe(token);
        await expect(capability.issue(`${recipient}-other`, 'minutes', nonce, KEY)).rejects.toThrow();
        expect(await capability.find(token)).toEqual({ recipient, scope: 'minutes' });
        expect(await capability.revoke(recipient)).toBe(0);
        expect(await capability.find(token)).toBeNull();
        expect(
          await handles.db.all(`SELECT recipient FROM ${first}_capabilities WHERE recipient IN (?, ?)`, [recipient, `${recipient}-other`]),
        ).toEqual([{ recipient }]);
      },
    );

    it('finds nothing once an expiry the caller set has passed, and never expires a token issued without one', async () => {
      let now = 1_000_000;
      const capability = new SqlRecipientCapability(handles.db, first, { now: () => now });
      const brief = await capability.issue('account-10', 'minutes', 'message-12', KEY, { expiresAt: 1_060_000 });
      const lasting = await capability.issue('account-10', 'minutes', 'message-13', KEY);
      expect(await capability.find(brief)).toEqual({ recipient: 'account-10', scope: 'minutes' });
      expect(await capability.issue('account-10', 'minutes', 'message-12', KEY, { expiresAt: 1_060_000 })).toBe(brief);
      await expect(capability.issue('account-10', 'minutes', 'message-12', KEY, { expiresAt: 2_000_000 })).rejects.toThrow();
      now = 1_060_000;
      expect(await capability.find(brief)).toBeNull();
      now = Number.MAX_SAFE_INTEGER;
      expect(await capability.find(lasting)).toEqual({ recipient: 'account-10', scope: 'minutes' });
    });

    it('marks and counts a token past its expiry on revoke, and refuses its nonce from then on', async () => {
      let now = 2_000_000;
      const capability = new SqlRecipientCapability(handles.db, first, { now: () => now });
      const lapsed = await capability.issue('account-23', 'minutes', 'message-26', KEY, { expiresAt: 2_060_000 });
      const live = await capability.issue('account-23', 'minutes', 'message-27', KEY);
      now = 2_060_000;
      expect(await capability.find(lapsed)).toBeNull();
      expect(await capability.find(live)).toEqual({ recipient: 'account-23', scope: 'minutes' });
      // Both rows are marked: the count is of the tokens not revoked before, the lapsed one among them.
      expect(await capability.revoke('account-23')).toBe(2);
      expect(await capability.find(live)).toBeNull();
      await expect(
        capability.issue('account-23', 'minutes', 'message-26', KEY, { expiresAt: 2_060_000 }),
      ).rejects.toThrow(/revoked/);
      expect(await capability.revoke('account-23')).toBe(0);
    });
  });
});
