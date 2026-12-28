/**
 * Our own revocations, told from a person's removal of the app. Zoom answers a call of its revocation endpoint with the
 * same `app_deauthorized` it sends when a person removes the app (https://devforum.zoom.us/t/app-uninstall-api/25653),
 * and nothing in the event says which of the two it was. So the keeper writes a record into the provider's durable inbox
 * before it asks Zoom, where every process that takes Zoom's webhooks reads it. Zoom cannot have sent the event before it
 * was asked, so the event of our own revocation always stands behind its record, whatever the clocks say.
 *
 * @module
 */
import { createHash, randomUUID } from 'node:crypto';
import type { IDurableInbox } from '@framers/agentos/io/channels/meetings';
import type { ZoomInboxValue, ZoomRtmsLogger } from './ZoomRtmsProvider.js';

/** A record as the inbox keeps it. It names no person: `user` is the Zoom user's id hashed with the record's own id. */
export type ZoomOwnRevocation = {
  user: string;
  /** The connection its own disconnect takes down; absent for a grant no connection was kept of. */
  generation?: string;
  /** Epoch milliseconds, on the provider's clock. */
  startedAt: number;
};

/**
 * What came of a disconnect at Zoom: `ended` on the answer Zoom documents for a revocation; `refused` where Zoom's own
 * JSON says that it did not revoke; `not_asked` where it did not come to that: the connection had gone or was a new one, or
 * the owner's lease was too long in coming or could not be had; `unknown` for all else, a timeout, an answer cut short, a
 * 5xx and an answer of another shape among them. `status` is that of an answer other than the documented one.
 */
export type ZoomRevocation = { outcome: 'ended' | 'refused' | 'unknown' | 'not_asked'; status?: number };

/** Where a keeper writes down that it is about to end a person's grant. */
export interface IZoomOwnRevocations {
  /** Resolves with the record's id once it stands where every process that takes Zoom's webhooks reads it. */
  begin(grant: { zoomUserId: string; generation?: string }): Promise<string>;
  /** Says how it went. A record that is not to stand is taken back: an event that comes after that is a person's removal. */
  settle(id: string, how: ZoomRevocation & { stands: boolean }): Promise<void>;
}

/** The latest a grant may have ended after a record began, by Zoom's time, for the event to be the answer to it. */
export const OWN_REVOCATION_WINDOW_MS = 5 * 60_000;
/** The longest before a record that a grant may have ended, on the provider's clock, for the event to be the answer to it: what clocks may differ by. */
export const BEFORE_RECORD_MS = 60_000;
/**
 * How long a connection must have stood when a grant ended for it to be of a newer grant than the one we were ending. It
 * has to stay above {@link ASK_WITHIN_MS}, with room for the time Zoom takes: otherwise a connection made between the
 * record and the grant's end counts as newer, and the event of our own revocation as a person's removal.
 */
export const NEWER_GRANT_MS = 10_000;
/** How long after its record a keeper may ask Zoom; past it a new record is written. It has to stay below {@link NEWER_GRANT_MS}. */
export const ASK_WITHIN_MS = 5_000;
/** How long a record stands: longer than the window and the oldest delivery the provider takes (`ZOOM_DELIVERY_MAX_AGE_MS`) together. */
export const OWN_REVOCATION_KEEP_MS = 2 * 60 * 60_000;

function userHash(id: string, zoomUserId: string): string {
  return createHash('sha256').update(`${id}:${zoomUserId}`).digest('hex');
}

/**
 * A place for the records in the inbox a provider drains. A provider gives its keeper one; a host does so itself, with
 * `ZoomTokenKeeper.recordRevocations`, for a keeper that no provider was given. `clock` is the provider's, on which the
 * times of Zoom's webhooks are read (default the system's); a `logger` with `info` is told what Zoom answered.
 */
export function zoomOwnRevocations(
  inbox: IDurableInbox<ZoomInboxValue>,
  options: { clock?: () => number; logger?: Pick<ZoomRtmsLogger, 'info'> } = {},
): IZoomOwnRevocations {
  return {
    async begin({ zoomUserId, generation }) {
      const id = `own-revocation:${randomUUID()}`;
      const startedAt = (options.clock ?? Date.now)();
      const ownRevocation: ZoomOwnRevocation = { user: userHash(id, zoomUserId), startedAt, ...(generation === undefined ? {} : { generation }) };
      const kept = await inbox.accept({ id, acceptedAt: startedAt, value: { headers: {}, rawBody: '', ownRevocation } });
      // an inbox whose database counts no changes answers false for what it stored, so the entry itself is looked for
      if (!kept && !(await inbox.pending()).some((entry) => entry.id === id)) throw new Error('the revocation could not be written down');
      return id;
    },
    async settle(id, { stands, outcome, status }) {
      if (!stands) await inbox.acknowledge(id);
      options.logger?.info?.(`[ZoomRtmsProvider] a revocation of our own: ${outcome}`, { state: 'revocation', outcome, ...(status === undefined ? {} : { status }) });
    },
  };
}

/** The end of a grant as Zoom's event tells it: whose, when, and when the connections the delivery names were made. */
export interface GrantEnd {
  zoomUserId: string;
  /** By Zoom's clock. */
  endedAt: number;
  /** The same on the provider's clock: when the delivery arrived, less its age. */
  endedHere: number;
  madeAt: readonly number[];
}

/** A record that stands, with its id in the inbox. */
export interface StandingRevocation {
  id: string;
  record: ZoomOwnRevocation;
}

/** Whether the event that ended a grant is the answer to a record it stands behind, of the same Zoom user. */
function answers(end: GrantEnd, record: ZoomOwnRevocation): boolean {
  // long after our call: the person's
  if (end.endedAt - record.startedAt > OWN_REVOCATION_WINDOW_MS) return false;
  // before our call: the person's too, delivered late
  if (record.startedAt - end.endedHere > BEFORE_RECORD_MS) return false;
  // a connection made since our call that was no longer new as the grant ended: a newer grant, and the event is the end of
  // that one. Its age is read on the provider's clock, the one the connection's time was written on: by Zoom's, a clock that
  // runs ahead of ours would make a connection of a second ago look older than it is
  return !end.madeAt.some((made) => made > record.startedAt && end.endedHere - made >= NEWER_GRANT_MS);
}

/**
 * What an event is held against: the record it answers, or, where it answers none, the nearest of its Zoom user, for the
 * line that says so. Undefined when no record of that person stands before it. `ms` is Zoom's time less the record's.
 */
export function ownRevocationBehind(end: GrantEnd, standing: readonly StandingRevocation[]): { record: ZoomOwnRevocation; ms: number; answers: boolean } | undefined {
  return standing
    .filter(({ id, record }) => record.user === userHash(id, end.zoomUserId))
    .map(({ record }) => ({ record, ms: end.endedAt - record.startedAt, answers: answers(end, record) }))
    // one it answers first, then one that began before the grant ended, then the nearest
    .sort((a, b) => Number(b.answers) - Number(a.answers) || Number(a.ms < 0) - Number(b.ms < 0) || Math.abs(a.ms) - Math.abs(b.ms))[0];
}
