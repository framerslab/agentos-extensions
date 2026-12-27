import { describe, it, expect } from 'vitest';
import { MemoryDurableInbox } from '@framers/agentos/io/channels/meetings';
import { InMemoryZoomTokenStore, ZOOM_SCOPES, ZoomNotConnectedError, ZoomTokenKeeper, missingScopes, type ZoomConnection } from '../src/tokens.js';
import { ZoomRtmsProvider, type ZoomInboxValue } from '../src/ZoomRtmsProvider.js';

const oauthBase = { clientId: 'client-id-1', clientSecret: 'not-a-real-secret', redirectUri: 'https://product.example.test/zoom/return' };

/** A fake of Zoom's token endpoint: each refresh answers the next pair, or the status a test set, and a revocation is confirmed unless a test answers it. */
function zoom() {
  const state = { refreshes: 0, fail: undefined as undefined | { status: number; error: string }, revoked: [] as string[], revocation: undefined as undefined | (() => Response), gate: undefined as undefined | Promise<void> };
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    const form = new URLSearchParams(String(init?.body ?? ''));
    if (String(url).endsWith('/oauth/revoke')) {
      state.revoked.push(form.get('token') ?? '');
      return state.revocation?.() ?? new Response('{"status":"success"}', { status: 200 });
    }
    if (state.gate) await state.gate;
    if (state.fail) return new Response(JSON.stringify({ error: state.fail.error }), { status: state.fail.status });
    state.refreshes += 1;
    return new Response(JSON.stringify({ access_token: `access-${state.refreshes + 1}`, refresh_token: `refresh-${state.refreshes + 1}`, expires_in: 3600, scope: ZOOM_SCOPES.join(' ') }), { status: 200 });
  }) as typeof fetch;
  return { state, impl };
}

async function connected(now: { t: number }) {
  const z = zoom();
  const store = new InMemoryZoomTokenStore();
  const keeper = new ZoomTokenKeeper({ store, oauth: { ...oauthBase, fetchImpl: z.impl }, clock: () => now.t });
  await keeper.connect({ ownerRef: 'owner-1', zoomUserId: 'u-1', zoomAccountId: 'a-1', tokens: { accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: now.t + 3_600_000, scope: ZOOM_SCOPES.join(' ') } });
  return { z, store, keeper };
}

/**
 * The same keeper, given to a provider: it writes each revocation of its own into the provider's inbox before it asks
 * Zoom. The provider is closed at once, so nothing drains that inbox here.
 */
async function recorded(now: { t: number }) {
  const c = await connected(now);
  const inbox = new MemoryDurableInbox<ZoomInboxValue>();
  const said: unknown[] = [];
  new ZoomRtmsProvider({
    clientId: 'client-id-1', webhookSecret: 'not-a-real-secret', workerUrl: 'https://worker.example.test', workerToken: 'not-a-real-secret', workerId: 'w1',
    tokens: c.keeper, inbox, clock: () => now.t, logger: { warn: () => undefined, info: (_line, fields) => { said.push(fields); } },
  }).close();
  /** The records that stand. */
  const standing = async () => (await inbox.pending()).map((entry) => entry.value.ownRevocation);
  return { ...c, now, inbox, said, standing };
}

describe('ZoomTokenKeeper', () => {
  it('answers the held token while it is good for a minute more, and refreshes when it is not', async () => {
    const now = { t: 1_000_000 };
    const { z, store, keeper } = await connected(now);
    expect(await keeper.accessToken('owner-1')).toBe('access-1');
    now.t += 3_600_000 - 60_001;
    expect(await keeper.accessToken('owner-1')).toBe('access-1');
    expect(z.state.refreshes).toBe(0);
    now.t += 2;
    expect(await keeper.accessToken('owner-1')).toBe('access-2');
    expect(await store.get('owner-1')).toMatchObject({ accessToken: 'access-2', refreshToken: 'refresh-2', version: 2, expiresAt: now.t + 3_600_000 });
  });
  it('makes one refresh for two callers at once', async () => {
    const now = { t: 0 };
    const { z, keeper } = await connected(now);
    now.t = 3_600_000;
    let open!: () => void;
    z.state.gate = new Promise<void>((resolve) => (open = resolve));
    const both = Promise.all([keeper.accessToken('owner-1'), keeper.accessToken('owner-1')]);
    open();
    expect(await both).toEqual(['access-2', 'access-2']);
    expect(z.state.refreshes).toBe(1);
  });
  it('refreshes on demand after Zoom refused the held token', async () => {
    const now = { t: 0 };
    const { z, keeper } = await connected(now);
    expect(await keeper.accessToken('owner-1', true)).toBe('access-2');
    expect(z.state.refreshes).toBe(1);
  });
  /** Holds the keeper's first read of the store until `open` is called, so a second call comes in while the first runs. */
  function holdFirstRead(store: InMemoryZoomTokenStore) {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const get = store.get.bind(store);
    let reads = 0;
    store.get = async (ownerRef: string) => {
      reads += 1;
      if (reads === 1) await gate;
      return get(ownerRef);
    };
    return { open: () => open(), get };
  }
  it('refreshes a forced call that comes in while an unforced one is answering the token the caller was refused with', async () => {
    const now = { t: 0 };
    const { z, store, keeper } = await connected(now);
    const held = holdFirstRead(store);
    const plain = keeper.accessToken('owner-1');
    const forced = keeper.accessToken('owner-1', true);
    held.open();
    expect(await plain).toBe('access-1');
    expect(await forced).toBe('access-2');
    expect(z.state.refreshes).toBe(1);
    expect(await held.get('owner-1')).toMatchObject({ accessToken: 'access-2', version: 2 });
  });
  it('gives a forced call the token an unforced refresh beside it has just made, with no second refresh', async () => {
    const now = { t: 0 };
    const { z, store, keeper } = await connected(now);
    now.t = 3_600_000;
    const held = holdFirstRead(store);
    const plain = keeper.accessToken('owner-1');
    const forced = keeper.accessToken('owner-1', true);
    held.open();
    expect(await Promise.all([plain, forced])).toEqual(['access-2', 'access-2']);
    expect(z.state.refreshes).toBe(1);
  });
  it('removes a connection whose grant is dead and says so', async () => {
    const now = { t: 0 };
    const { z, store, keeper } = await connected(now);
    now.t = 3_600_000;
    z.state.fail = { status: 400, error: 'invalid_grant' };
    await expect(keeper.accessToken('owner-1')).rejects.toMatchObject({ name: 'ZoomNotConnectedError', why: 'dead' });
    expect(await store.get('owner-1')).toBeUndefined();
    await expect(keeper.accessToken('owner-1')).rejects.toBeInstanceOf(ZoomNotConnectedError);
  });
  it('uses the row another writer rotated first, and never removes it', async () => {
    const now = { t: 0 };
    const { z, store, keeper } = await connected(now);
    now.t = 3_600_000;
    z.state.fail = { status: 400, error: 'invalid_grant' };
    // another writer rotates the row after this keeper read it under the lease and before Zoom answers its refresh:
    // Zoom refuses the refresh token this keeper sent, its removal of version 1 finds version 2, and it uses that row
    const held = await store.get('owner-1');
    const original = store.get.bind(store);
    let reads = 0;
    store.get = async (ownerRef: string) => {
      reads += 1;
      const row = await original(ownerRef);
      if (reads === 2) await store.rotate(ownerRef, held!.version, { accessToken: 'access-other', refreshToken: 'refresh-other', expiresAt: now.t + 3_600_000, scope: '' }, now.t);
      return row;
    };
    expect(await keeper.accessToken('owner-1')).toBe('access-other');
    expect(reads).toBe(3);
    expect(await original('owner-1')).toMatchObject({ version: 2, accessToken: 'access-other', refreshToken: 'refresh-other' });
  });
  it('holds the shared refresh lease until the rotated pair has been written', async () => {
    const now = { t: 0 };
    const { z, store, keeper } = await connected(now);
    now.t = 3_600_000;
    let writing!: () => void;
    let resume!: () => void;
    const entered = new Promise<void>((resolve) => { writing = resolve; });
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const rotate = store.rotate.bind(store);
    store.rotate = async (...args) => { writing(); await gate; return rotate(...args); };
    const second = new ZoomTokenKeeper({ store, oauth: { ...oauthBase, fetchImpl: z.impl }, clock: () => now.t });
    const first = keeper.accessToken('owner-1');
    await entered;
    const other = second.accessToken('owner-1');
    await Promise.resolve();
    expect(z.state.refreshes).toBe(1);
    expect(await store.get('owner-1')).toMatchObject({ version: 1 });
    resume();
    expect(await Promise.all([first, other])).toEqual(['access-2', 'access-2']);
    expect(z.state.refreshes).toBe(1);
    expect(await store.get('owner-1')).toMatchObject({ refreshToken: 'refresh-2', version: 2 });
    expect(await store.remove('owner-1', 1)).toBe(false);
    expect(await store.get('owner-1')).toMatchObject({ version: 2 });
  });

  it('keeps the connection through a fault of the moment', async () => {
    const now = { t: 0 };
    const { z, store, keeper } = await connected(now);
    now.t = 3_600_000;
    z.state.fail = { status: 503, error: 'unavailable' };
    await expect(keeper.accessToken('owner-1')).rejects.toMatchObject({ name: 'ZoomOAuthError', status: 503 });
    expect(await store.get('owner-1')).toMatchObject({ version: 1 });
  });
  it('disconnects: revokes at Zoom, removes the row, and removes it even when Zoom cannot be reached', async () => {
    const now = { t: 0 };
    const { z, store, keeper } = await connected(now);
    expect(await keeper.disconnect('owner-1')).toBe(true);
    expect(z.state.revoked).toEqual(['access-1']);
    expect(await store.get('owner-1')).toBeUndefined();
    expect(await keeper.disconnect('owner-1')).toBe(false);
    const again = await connected(now);
    again.z.state.revoked = [];
    const failing = new ZoomTokenKeeper({ store: again.store, oauth: { ...oauthBase, fetchImpl: (async () => { throw new Error('unreachable'); }) as typeof fetch }, clock: () => now.t });
    expect(await failing.disconnect('owner-1')).toBe(true);
    expect(await again.store.get('owner-1')).toBeUndefined();
  });
  it('disconnects a connection past its hour by refreshing first, so the revocation names a live token', async () => {
    const now = { t: 0 };
    const { z, store, keeper } = await connected(now);
    now.t = 3_600_000;
    expect(await keeper.disconnect('owner-1')).toBe(true);
    expect(z.state.refreshes).toBe(1);
    expect(z.state.revoked).toEqual(['access-2']);
    expect(await store.get('owner-1')).toBeUndefined();
  });
  it('disconnects a grant Zoom calls dead without a revocation, and revokes the held token through a fault of the moment', async () => {
    const now = { t: 0 };
    const dead = await connected(now);
    const down = await connected(now);
    now.t = 3_600_000;
    dead.z.state.fail = { status: 400, error: 'invalid_grant' };
    expect(await dead.keeper.disconnect('owner-1')).toBe(true);
    expect(dead.z.state.revoked).toEqual([]);
    expect(await dead.store.get('owner-1')).toBeUndefined();
    down.z.state.fail = { status: 503, error: 'unavailable' };
    expect(await down.keeper.disconnect('owner-1')).toBe(true);
    expect(down.z.state.revoked).toEqual(['access-1']);
    expect(await down.store.get('owner-1')).toBeUndefined();
  });
  it('asks Zoom nothing when its revocation cannot be written down, and keeps the connection', async () => {
    const { z, store, keeper, inbox } = await recorded({ t: 0 });
    inbox.accept = async () => { throw new Error('the database is down'); };
    await expect(keeper.disconnect('owner-1')).rejects.toThrow('the database is down');
    // refused without an error, and not there: whoever takes Zoom's event would not know whose doing it is
    inbox.accept = async () => false;
    await expect(keeper.disconnect('owner-1')).rejects.toThrow('could not be written down');
    expect(z.state.revoked).toEqual([]);
    expect(await store.get('owner-1')).toMatchObject({ accessToken: 'access-1' });
  });
  it('takes its record back when Zoom was not asked, or refused a token that a later connection had replaced, and lets it stand otherwise', async () => {
    const refusal = () => new Response('{"status":false,"errorCode":-1,"errorMessage":"500 Internal Server Error","result":null}', { status: 200 });
    /** Another owner's connection of the same Zoom user, made at a time. */
    const another = (store: InMemoryZoomTokenStore, at: number) => store.put({ ownerRef: 'owner-2', zoomUserId: 'u-1', zoomAccountId: 'a-1', accessToken: 'access-9', refreshToken: 'refresh-9', expiresAt: at + 3_600_000, scope: '', createdAt: at, updatedAt: at });
    const cases: Array<[string, { stands: boolean; said: unknown[] }, (h: Awaited<ReturnType<typeof recorded>>) => unknown]> = [
      ['the connection had gone', { stands: false, said: [{ state: 'revocation', outcome: 'not_asked' }] }, ({ inbox, store }) => {
        const accept = inbox.accept.bind(inbox);
        inbox.accept = async (entry) => { await store.remove('owner-1'); return accept(entry); };
      }],
      ['the grant was dead, so none was written', { stands: false, said: [] }, ({ now, z }) => { now.t = 3_600_000; z.state.fail = { status: 400, error: 'invalid_grant' }; }],
      ['Zoom refused a replaced token', { stands: false, said: [{ state: 'revocation', outcome: 'refused', status: 200 }] }, ({ z, store }) => { z.state.revocation = refusal; return another(store, 1_001); }],
      ['Zoom refused a token that was refreshed for this, after the later connection', { stands: true, said: [{ state: 'revocation', outcome: 'refused', status: 200 }] }, async ({ now, z, store }) => {
        z.state.revocation = refusal;
        await another(store, 1_001);
        now.t = 3_600_000;
      }],
      ['Zoom refused a token that had been refreshed after the later connection', { stands: true, said: [{ state: 'revocation', outcome: 'refused', status: 200 }] }, async ({ now, z, store, keeper }) => {
        z.state.revocation = refusal;
        await another(store, 1_001);
        now.t = 2_000;
        await keeper.accessToken('owner-1', true);
      }],
      ['Zoom refused the newest token', { stands: true, said: [{ state: 'revocation', outcome: 'refused', status: 200 }] }, ({ z, store }) => { z.state.revocation = refusal; return another(store, 999); }],
      ['Zoom confirmed', { stands: true, said: [{ state: 'revocation', outcome: 'ended' }] }, () => undefined],
      ['Zoom confirmed though a later connection stood', { stands: true, said: [{ state: 'revocation', outcome: 'ended' }] }, ({ store }) => another(store, 1_001)],
      ['the answer was cut, and a later connection stood', { stands: true, said: [{ state: 'revocation', outcome: 'unknown', status: 200 }] }, ({ z, store }) => {
        z.state.revocation = () => new Response(new ReadableStream({ start: (controller) => { controller.error(new Error('socket hang up')); } }), { status: 200 });
        return another(store, 1_001);
      }],
      ['Zoom had a fault', { stands: true, said: [{ state: 'revocation', outcome: 'unknown', status: 503 }] }, ({ z }) => { z.state.revocation = () => new Response('{"error":"server_error"}', { status: 503 }); }],
      ['nothing answered', { stands: true, said: [{ state: 'revocation', outcome: 'unknown' }] }, ({ z }) => { z.state.revocation = () => { throw new TypeError('fetch failed'); }; }],
      ['the lease could not be had after the record', { stands: false, said: [{ state: 'revocation', outcome: 'not_asked' }] }, ({ inbox, store }) => {
        const accept = inbox.accept.bind(inbox);
        inbox.accept = async (entry) => { store.withRefreshLease = () => Promise.reject(new Error('no connection to the database in time')); return accept(entry); };
      }],
      ['the connection could not be read after the record', { stands: false, said: [{ state: 'revocation', outcome: 'not_asked' }] }, ({ inbox, store }) => {
        const accept = inbox.accept.bind(inbox);
        inbox.accept = async (entry) => { store.get = () => Promise.reject(new Error('the database is down')); return accept(entry); };
      }],
      ['the connection could not be removed', { stands: true, said: [] }, ({ store }) => { store.remove = async () => { throw new Error('the database is down'); }; }],
    ];
    const found: Record<string, unknown> = {};
    for (const [name, , arrange] of cases) {
      const h = await recorded({ t: 1_000 });
      await arrange(h);
      await h.keeper.disconnect('owner-1').catch(() => undefined);
      found[name] = { stands: (await h.standing()).length === 1, said: h.said };
    }
    expect(found).toEqual(Object.fromEntries(cases.map(([name, expected]) => [name, expected])));
  });
  it("writes a new record when a new connection had taken the owner's place before Zoom was asked, and when the lease came more than five seconds after the record", async () => {
    const h = await recorded({ t: 1_000 });
    const accept = h.inbox.accept.bind(h.inbox);
    let anew: ZoomConnection | undefined;
    h.inbox.accept = async (entry) => {
      const kept = await accept(entry);
      // the connection went and the owner made a new one in between; over one that is closing none can be made
      if (anew === undefined) {
        await h.store.remove('owner-1');
        anew = await h.keeper.connect({ ownerRef: 'owner-1', zoomUserId: 'u-1', zoomAccountId: 'a-1', tokens: { accessToken: 'access-anew', refreshToken: 'refresh-anew', expiresAt: 3_601_000, scope: '' } });
      }
      return kept;
    };
    expect(await h.keeper.disconnect('owner-1')).toBe(true);
    expect(h.z.state.revoked).toEqual(['access-anew']);
    expect(await h.standing()).toMatchObject([{ generation: anew?.generation }]);
    expect(await h.store.get('owner-1')).toBeUndefined();

    // a dispatch that has the owner's lease first may hold it for as long as the media worker and Zoom take to answer it
    const late = await recorded({ t: 1_000 });
    const acceptLate = late.inbox.accept.bind(late.inbox);
    let dispatched = false;
    late.inbox.accept = async (entry) => {
      const kept = await acceptLate(entry);
      if (!dispatched) void late.store.withRefreshLease('owner-1', async () => { late.now.t += 5_001; });
      dispatched = true;
      return kept;
    };
    expect(await late.keeper.disconnect('owner-1')).toBe(true);
    expect(late.z.state.revoked).toEqual(['access-1']);
    expect(await late.standing()).toMatchObject([{ startedAt: 6_001 }]);
  });
  it('gives up when it can never ask Zoom soon after its record: Zoom is asked nothing, no record stands and the connection is kept, closing, until a disconnect ends it', async () => {
    const h = await recorded({ t: 1_000 });
    const accept = h.inbox.accept.bind(h.inbox);
    h.inbox.accept = async (entry) => {
      const kept = await accept(entry);
      h.now.t += 5_001;
      return kept;
    };
    await expect(h.keeper.disconnect('owner-1')).rejects.toThrow('Zoom could not be asked soon enough');
    expect(h.z.state.revoked).toEqual([]);
    expect(await h.standing()).toEqual([]);
    expect(await h.store.get('owner-1')).toMatchObject({ accessToken: 'access-1', closing: true });
  });
  it('marks the connection closing before it lets go of the lease, so that no run is started on it between that and the lease Zoom is asked in', async () => {
    const h = await recorded({ t: 1_000 });
    const accept = h.inbox.accept.bind(h.inbox);
    const between: Array<boolean | undefined> = [];
    let refused = '';
    // the record is written between the two leases: what stands in the store then is what a dispatch would find, and
    // a connection of the owner made then is refused, as over any connection that is closing
    h.inbox.accept = async (entry) => {
      between.push((await h.store.get('owner-1'))?.closing);
      await h.keeper.connect({ ownerRef: 'owner-1', zoomUserId: 'u-1', zoomAccountId: 'a-1', tokens: { accessToken: 'access-anew', refreshToken: 'refresh-anew', expiresAt: 3_601_000, scope: '' } })
        .catch((error: Error) => { refused = error.message; });
      return accept(entry);
    };
    expect(await h.keeper.disconnect('owner-1')).toBe(true);
    expect(between).toEqual([true]);
    expect(refused).toBe('connection closure pending');
    expect(h.z.state.revoked).toEqual(['access-1']);
    expect(await h.store.get('owner-1')).toBeUndefined();
  });
  it('waits for a connection that is being written, and ends it', async () => {
    const { z, store, keeper } = await connected({ t: 0 });
    await store.remove('owner-1');
    const put = store.put.bind(store);
    let write = (): void => undefined;
    const written = new Promise<void>((resolve) => { write = resolve; });
    store.put = async (connection) => { await written; return put(connection); };
    const connecting = keeper.connect({ ownerRef: 'owner-1', zoomUserId: 'u-1', zoomAccountId: 'a-1', tokens: { accessToken: 'access-anew', refreshToken: 'refresh-anew', expiresAt: 3_600_000, scope: '' } });
    const disconnected = keeper.disconnect('owner-1');
    write();
    await connecting;
    expect(await disconnected).toBe(true);
    expect(z.state.revoked).toEqual(['access-anew']);
    expect(await store.get('owner-1')).toBeUndefined();
  });
  it('finds connections by Zoom user, and names the scopes a grant lacks', async () => {
    const now = { t: 0 };
    const { store } = await connected(now);
    expect((await store.byZoomUser('u-1')).map((c) => c.ownerRef)).toEqual(['owner-1']);
    expect(await store.byZoomUser('u-2')).toEqual([]);
    expect(missingScopes(ZOOM_SCOPES.join(' '))).toEqual([]);
    expect(missingScopes('meeting:read:meeting user:read:user')).toEqual(['meeting:read:meeting_audio', 'meeting:update:participant_rtms_app_status']);
  });
});
