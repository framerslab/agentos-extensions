import { STATUS_CODES } from 'node:http';
import type { Api } from 'grammy';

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
function refused(code: string | number, description: string): TelegramChannelRefusal {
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

function hasTokenFragment(value: string, token: string): boolean {
  for (let i = 0; i + 8 <= value.length; i++) {
    if (token.includes(value.slice(i, i + 8))) return true;
  }
  return false;
}

export function telegramFailure(error: unknown, token: string): TelegramChannelRefusal {
  const { error_code: code, description } = (error ?? {}) as { error_code?: number; description?: string };
  if (!code || !Number.isInteger(code) || code < 400 || code > 599) {
    return refused('request_failed', 'Telegram did not return a valid response.');
  }
  const reason = code === 401 ? 'Unauthorized' : explanations.find((text) => text === description) ?? STATUS_CODES[code];
  return refused(code, reason && !hasTokenFragment(reason, token) ? reason : 'Telegram returned an error.');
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

function validUsername(value: unknown, token: string): value is string {
  return typeof value === 'string' && /^\w{1,32}$/.test(value) && !hasTokenFragment(value, token);
}
