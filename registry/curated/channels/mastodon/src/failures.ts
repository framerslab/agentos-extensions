// Every failure carries only the package's own wording, chosen from the HTTP status and an exact
// match against a short list of answers Mastodon v4.5.0 gives. Text the server sent is never
// returned, logged or thrown, since a server can echo the bearer in any encoding.
// The answers come from
// https://github.com/mastodon/mastodon/blob/v4.5.0/app/controllers/api/base_controller.rb#L23-L74
// and https://github.com/mastodon/mastodon/blob/v4.5.0/app/controllers/concerns/api/error_handling.rb.

/** Why the instance answered as it did, in the package's words. */
const REASONS: Record<string, string> = {
  bad_request: 'The instance could not read the request.',
  unauthorized: 'The instance did not accept the access token.',
  insufficient_scope: 'The access token lacks a scope this action needs.',
  account_disabled: 'The account is disabled.',
  account_unconfirmed: 'The account has no confirmed email address.',
  account_pending: 'The account is waiting for approval.',
  forbidden: 'The instance does not allow this action.',
  not_found: 'The instance could not find what the request names.',
  too_large: 'The request was too large for the instance.',
  rate_limited: 'The instance asked for fewer requests. Wait before trying again.',
  server_unavailable: 'The instance could not answer the request.',
  validation_failed: 'The instance found the request invalid.',
  duplicate_record: 'The instance reported a duplicate record, so the status can exist.',
  media_not_ready: 'A picture had not finished processing.',
  rejected: 'The instance rejected the request.',
};

// Exact answers that name a more specific reason than their status does.
const KNOWN_ERRORS: Record<string, string> = {
  'This action is outside the authorized scopes': 'insufficient_scope',
  'Your login is currently disabled': 'account_disabled',
  'Your login is missing a confirmed e-mail address': 'account_unconfirmed',
  'Your login is currently pending approval': 'account_pending',
  'Duplicate record': 'duplicate_record',
  'Record invalid': 'validation_failed',
  // https://github.com/mastodon/mastodon/blob/v4.5.0/config/locales/en.yml#L1644
  'Cannot attach files that have not finished processing. Try again in a moment!': 'media_not_ready',
};

/** A reason code for an HTTP answer, or undefined when the status names none. */
export function reasonFor(httpStatus: number, error: unknown): string | undefined {
  if (typeof error === 'string' && Object.hasOwn(KNOWN_ERRORS, error)) return KNOWN_ERRORS[error];
  // ActiveRecord::RecordInvalid, worded by
  // https://github.com/rails/rails/blob/v8.0.3/activerecord/lib/active_record/locale/en.yml#L17
  if (httpStatus === 422 && typeof error === 'string' && error.startsWith('Validation failed: ')) return 'validation_failed';
  if (httpStatus === 400) return 'bad_request';
  if (httpStatus === 401) return 'unauthorized';
  if (httpStatus === 403) return 'forbidden';
  if (httpStatus === 404) return 'not_found';
  if (httpStatus === 413) return 'too_large';
  if (httpStatus === 422) return 'rejected';
  if (httpStatus === 429) return 'rate_limited';
  if (httpStatus >= 500 && httpStatus <= 599) return 'server_unavailable';
}

/** The sentence for a reason code. */
export function reasonText(code: string): string {
  return REASONS[code] ?? '';
}

/** A code and message for a failed step: the step's own message, then the reason when known. */
export function describe(httpStatus: number, error: unknown, code: string, message: string) {
  const reason = reasonFor(httpStatus, error);
  return reason ? { httpStatus, code: reason, message: message + ' ' + REASONS[reason] } : { httpStatus, code, message };
}

/** The HTTP status and error field of an SDK error, read without keeping any other part of it. */
export function sdkAnswer(error: unknown): { httpStatus: number; error: unknown } | undefined {
  if (typeof error !== 'object' || error === null) return;
  const { statusCode, message } = error as { statusCode?: unknown; message?: unknown };
  return Number.isInteger(statusCode) ? { httpStatus: statusCode as number, error: message } : undefined;
}

/** An error thrown by the configured service. Its message is the package's own wording. */
export class MastodonRequestError extends Error {
  constructor(message: string, readonly code: string, readonly httpStatus?: number) {
    super(message);
    this.name = 'MastodonRequestError';
  }
}

/** Run an SDK call and rethrow any failure in the package's words. */
export async function inOwnWords<T>(run: () => Promise<T>, message: string): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof MastodonRequestError) throw error;
    if (error instanceof Error && error.message === NOT_INITIALIZED) throw error;
    const answer = sdkAnswer(error);
    if (!answer) throw new MastodonRequestError(message, 'request_failed');
    const described = describe(answer.httpStatus, answer.error, 'request_failed', message);
    throw new MastodonRequestError(described.message, described.code, answer.httpStatus);
  }
}

export const NOT_INITIALIZED = 'Mastodon service not initialized';

/** The message a tool returns for a failure: the package's own wording only. */
export function toolError(error: unknown, message: string): string {
  if (error instanceof MastodonRequestError) {
    const reason = reasonText(error.code);
    return reason ? message + ' ' + reason : message;
  }
  if (error instanceof Error && error.message === NOT_INITIALIZED) return NOT_INITIALIZED;
  const answer = sdkAnswer(error);
  return answer ? describe(answer.httpStatus, answer.error, '', message).message : message;
}
