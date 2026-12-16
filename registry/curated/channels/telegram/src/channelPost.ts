import { STATUS_CODES } from 'node:http';
import { GrammyError, HttpError, type Api } from 'grammy';

/** Maximum number of Unicode code points in a plain Telegram message. */
export const TELEGRAM_MESSAGE_LIMIT = 4096;
/** Maximum number of Unicode code points in a Telegram photo caption. */
export const TELEGRAM_CAPTION_LIMIT = 1024;

/** A bot credential and one channel ID or public @username, supplied for this call only. */
export interface TelegramChannelTarget {
  botToken: string;
  channel: number | string;
}

/** Send literal text or a single photo (URL or file ID) with an optional literal caption. */
export type TelegramChannelPost = TelegramChannelTarget & (
  | { text: string; photo?: never; caption?: never }
  | { photo: string; caption?: string; text?: never }
);

/** The bot and the channel where Telegram verified its right to post. */
export interface TelegramChannelAccess {
  status: 'confirmed';
  botId: number;
  botUsername: string;
  channelId: number;
  channelUsername?: string;
}

/** A local check failed, or Telegram explicitly declined the request. */
export interface TelegramChannelRefusal {
  status: 'refused';
  code: string | number;
  description: string;
}

/** A read-only channel check never attempts to post. */
export type TelegramChannelCheck = TelegramChannelAccess | TelegramChannelRefusal;

/** Only a confirmed post has a usable message ID. An unknown post may already exist. */
export type TelegramChannelPostResult =
  | (TelegramChannelAccess & { messageId: number })
  | TelegramChannelRefusal
  | { status: 'unknown'; code: string | number; description: string };

/** Build a refusal without copying input or transport errors into the result. */
export function refused(code: string | number, description: string): TelegramChannelRefusal {
  return { status: 'refused', code, description };
}

// Return only known explanations. A proxy can echo a credential in arbitrary encodings,
// even in a string with no URL punctuation. Never interpolate free-form reply text.
const explanations = [
  'Bad Request: chat not found',
  'Bad Request: message text is empty',
  'Bad Request: message is too long',
  'Bad Request: message caption is too long',
  'Bad Request: not enough rights to send text messages to the chat',
  'Bad Request: not enough rights to send photos to the chat',
  'Bad Request: wrong file identifier/HTTP URL specified',
  'Bad Request: failed to get HTTP URL content',
  'Bad Request: wrong type of the web page content',
  'Bad Request: photo must be non-empty',
  'Bad Request: PHOTO_INVALID_DIMENSIONS',
  'Bad Request: CHAT_WRITE_FORBIDDEN',
  'Bad Request: CHAT_ADMIN_REQUIRED',
  'Forbidden: bot is not a member of the channel',
  'Forbidden: bot was kicked from the channel chat',
  'Forbidden: bot is not a member of the channel chat',
];

/** Whether the text holds any eight consecutive characters of the token. */
export function hasTokenFragment(value: string, token: string): boolean {
  for (let i = 0; i + 8 <= value.length; i++) {
    if (token.includes(value.slice(i, i + 8))) return true;
  }
  return false;
}

// Telegram's flood-control reply. Its delay is also in parameters.retry_after.
const retryAfter = /^Too Many Requests: retry after \d{1,9}$/;

/** A known Telegram explanation, or the standard text for the status code. */
function safeDescription(code: number, description: unknown, token: string): string {
  const known = typeof description === 'string'
    && (explanations.includes(description) || (code === 429 && retryAfter.test(description)));
  const reason = code === 401 ? 'Unauthorized' : known ? description as string : STATUS_CODES[code];
  return reason && !hasTokenFragment(reason, token) ? reason : 'Telegram returned an error.';
}

/** Keep only the numeric fields Telegram documents for automatic handling. */
function safeParameters(parameters: unknown): { retry_after?: number; migrate_to_chat_id?: number } {
  const { retry_after: delay, migrate_to_chat_id: chatId } = (parameters ?? {}) as Record<string, unknown>;
  return {
    ...(Number.isSafeInteger(delay) && (delay as number) >= 0 ? { retry_after: delay as number } : {}),
    ...(Number.isSafeInteger(chatId) ? { migrate_to_chat_id: chatId as number } : {}),
  };
}

export function telegramFailure(error: unknown, token: string): TelegramChannelRefusal {
  const { error_code: code, description } = (error ?? {}) as { error_code?: number; description?: string };
  if (!code || !Number.isInteger(code) || code < 400 || code > 599) {
    return refused('request_failed', 'Telegram did not return a valid response.');
  }
  return refused(code, safeDescription(code, description, token));
}

/**
 * Whether a Bot API reply has Telegram's shape: `ok` is the Boolean true with a
 * result, or the Boolean false with an integer error code and a string description.
 * https://core.telegram.org/bots/api#making-requests
 */
export function isBotApiReply(reply: unknown): boolean {
  if (typeof reply !== 'object' || reply === null) return false;
  const { ok, result, error_code: code, description } = reply as Record<string, unknown>;
  if (ok === true) return result !== undefined && result !== null;
  return ok === false && Number.isInteger(code) && typeof description === 'string';
}

/** grammY's own Bot API error, without the payload or any free-form reply text. */
export function safeGrammyError(method: string, reply: unknown, token: string): GrammyError {
  const { error_code: code, parameters } = reply as { error_code: number; parameters?: unknown };
  const description = safeDescription(code, (reply as { description?: unknown }).description, token);
  return new GrammyError(`Call to '${method}' failed!`, {
    ok: false, error_code: code, description, parameters: safeParameters(parameters),
  }, method, {});
}

/** grammY's own network error, without a cause that can carry the request URL. */
export function safeHttpError(method: string): HttpError {
  return new HttpError(`Network request for '${method}' failed!`, new Error('Telegram request failed.'));
}

/** Keep the client exception independent of the original payload, cause and response. */
export function telegramError(error: unknown, token: string, message = 'Telegram request failed'): Error {
  const { code, description } = telegramFailure(error, token);
  return Object.assign(new Error(`${message}: ${code}: ${description}`), { error_code: code, description });
}

/** Check the call's credential and destination before constructing a client. */
export function validateTarget({ botToken, channel }: TelegramChannelTarget): TelegramChannelRefusal | undefined {
  if (typeof botToken !== 'string' || !botToken.trim()) {
    return refused('missing_token', 'A bot token is required for this call.');
  }
  if (!/^\d+:[\w-]+$/.test(botToken)) {
    return refused('invalid_token', 'Invalid bot token format.');
  }
  if (typeof channel === 'string' && /^@\w{1,32}$/.test(channel)) return;
  const id = typeof channel === 'string' && /^-[1-9]\d*$/.test(channel) ? Number(channel) : channel;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id >= 0) {
    return refused('invalid_channel', 'Supply a channel ID or @username.');
  }
}

/** Validate the whole post before any Bot API request. Never trim or split the submitted text. */
export function validatePost({ text, photo, caption }: TelegramChannelPost): TelegramChannelRefusal | undefined {
  if (photo === undefined) {
    if (typeof text !== 'string' || !text.trim() || caption !== undefined || [...text].length > TELEGRAM_MESSAGE_LIMIT) {
      return refused('invalid_message', `Supply a message of 1 to ${TELEGRAM_MESSAGE_LIMIT} characters.`);
    }
  } else {
    if (typeof photo !== 'string' || !photo.trim() || text !== undefined) {
      return refused('invalid_photo', 'Supply one photo with an optional caption.');
    }
    if (caption !== undefined && (typeof caption !== 'string' || [...caption].length > TELEGRAM_CAPTION_LIMIT)) {
      return refused('invalid_caption', `Supply a caption of at most ${TELEGRAM_CAPTION_LIMIT} characters.`);
    }
  }
}

/** Resolve a handle once, then use the same numeric ID for the membership check and the send. */
export async function verifyChannel(
  api: Api,
  me: Awaited<ReturnType<Api['getMe']>>,
  channel: string | number,
  token: string,
): Promise<TelegramChannelCheck> {
  if (me?.is_bot !== true || !Number.isSafeInteger(me.id) || me.id <= 0 || !validUsername(me.username, token)) {
    return refused('invalid_bot', 'Telegram did not identify the bot.');
  }
  const destination = typeof channel === 'string' && channel.startsWith('@') ? channel : Number(channel);
  const chat = await api.getChat(destination);
  if (chat?.type !== 'channel' || !Number.isSafeInteger(chat.id) || chat.id >= 0
    || ('is_direct_messages' in chat && chat.is_direct_messages)) {
    return refused('not_channel', 'The destination is not a broadcast channel.');
  }
  const names = [chat.username, ...(Array.isArray(chat.active_usernames) ? chat.active_usernames : [])]
    .filter((name): name is string => validUsername(name, token));
  const username = names[0];
  const matches = typeof destination === 'string'
    ? names.some((name) => name.toLowerCase() === destination.slice(1).toLowerCase())
    : chat.id === destination;
  if (!matches) {
    return refused('channel_mismatch', 'Telegram returned a different channel.');
  }
  const denied = await checkPostingRights(api, chat.id, me.id);
  if (denied) return denied;
  return {
    status: 'confirmed', botId: me.id, botUsername: me.username, channelId: chat.id,
    ...(username ? { channelUsername: username } : {}),
  };
}

export async function checkPostingRights(
  api: Api, channelId: number, botId: number,
): Promise<TelegramChannelRefusal | undefined> {
  const member = await api.getChatMember(channelId, botId);
  if (member?.user?.id !== botId || member.user.is_bot !== true
    || member.status !== 'administrator' || member.can_post_messages !== true) {
    return refused('cannot_post', 'The bot lacks permission to post in this channel.');
  }
}

export function validUsername(value: unknown, token: string): value is string {
  return typeof value === 'string' && /^\w{1,32}$/.test(value) && !hasTokenFragment(value, token);
}
