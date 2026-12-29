import { describe, expect, it } from 'vitest';
import { farewellFor } from '../farewell.js';

const DELETED = 'Leaving now; everything I took is being deleted.';
const PLAIN = 'Leaving now.';

describe('the farewell', () => {
  it("says what it took is being deleted after a participant's stop that deletes it, and only then", () => {
    expect(farewellFor('stopped_by_participant', 'purge')).toBe(DELETED);
    // a job from a product or a scheduler older than the rule: its stop purges
    expect(farewellFor('stopped_by_participant', undefined)).toBe(DELETED);
  });

  it("never says so on a run sent to keep what it took, nor for a leave that no participant asked for", () => {
    expect(farewellFor('stopped_by_participant', 'leave')).toBe(PLAIN);
    for (const reason of ['stopped_by_owner', 'alone', 'cap', 'ended']) {
      for (const rule of ['purge', 'leave', undefined] as const) expect({ reason, rule, said: farewellFor(reason, rule) }).toEqual({ reason, rule, said: PLAIN });
    }
  });
});
