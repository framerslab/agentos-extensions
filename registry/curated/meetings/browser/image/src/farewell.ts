import type { JobMessage } from './protocol.js';

/**
 * What the bot says in the chat as it leaves. After a participant's stop on a run whose stop deletes what it took, it says
 * so: the person who typed the phrase was promised it. On a run sent to keep what it took (`onParticipantStop: 'leave'`)
 * nothing is deleted, so it says only that it leaves, as it does for every other reason. A job with no rule comes from a
 * product or a scheduler older than the field, whose every stop purges.
 *
 * @param reason - Why the bot leaves: its own reason, or the one the `leave` command carried.
 * @param onParticipantStop - The run's rule, from its job.
 */
export function farewellFor(reason: string, onParticipantStop: JobMessage['onParticipantStop']): string {
  return reason === 'stopped_by_participant' && onParticipantStop !== 'leave' ? 'Leaving now; everything I took is being deleted.' : 'Leaving now.';
}
