/**
 * Regression pin for the pack's grammY range.
 *
 * `allowedUpdatesWithoutBusiness()` reads `API_CONSTANTS.DEFAULT_UPDATE_TYPES`
 * from grammY. grammY 1.21.0 exports no `API_CONSTANTS`; 1.21.1 is the first
 * release that does. A range whose floor is 1.21.0 lets an install that holds
 * grammY 1.21.0 resolve it, and turning business updates off then throws
 * "Cannot read properties of undefined" when the service starts.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** The first grammY release that exports `API_CONSTANTS`. */
const FIRST_GRAMMY_WITH_API_CONSTANTS = [1, 21, 1] as const;
/**
 * The first grammY release whose API client calls the `fetch` option. Earlier
 * releases ignore it and send through node-fetch, so the send-only client's
 * request guards never run.
 */
const FIRST_GRAMMY_WITH_FETCH_OPTION = [1, 31, 1] as const;

function expectFloor(want: readonly [number, number, number], missing: string) {
  const shipped = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    dependencies: Record<string, string>;
  };
  const range = shipped.dependencies.grammy;
  const floor = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(range);
  expect(floor, `grammY range ${range} is not a caret range`).not.toBeNull();
  const [major, minor, patch] = floor!.slice(1).map(Number);
  const [wantMajor, wantMinor, wantPatch] = want;
  expect(major).toBe(wantMajor);
  const atLeast = minor > wantMinor || (minor === wantMinor && patch >= wantPatch);
  expect(atLeast, `grammY range ${range} admits a release ${missing}`).toBe(true);
}

describe('package.json', () => {
  it('admits no grammY release without API_CONSTANTS', () => {
    expectFloor(FIRST_GRAMMY_WITH_API_CONSTANTS, 'without API_CONSTANTS');
  });

  it('admits no grammY release that ignores the fetch option', () => {
    expectFloor(FIRST_GRAMMY_WITH_FETCH_OPTION, 'that ignores the fetch option');
  });
});
