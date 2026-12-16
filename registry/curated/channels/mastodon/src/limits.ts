import { imageSize } from 'image-size';
import type { mastodon } from 'masto';

/** Snapshot of one instance's status and attachment configuration. Size limits are bytes. */
export interface MastodonInstanceLimits {
  readonly maxCharacters: number;
  readonly charactersReservedPerUrl: number;
  readonly maxMediaAttachments: number;
  readonly supportedMimeTypes: readonly string[];
  readonly imageSizeLimit: number;
  readonly videoSizeLimit?: number;
  /** Maximum width times height, when advertised. */
  readonly imageMatrixLimit?: number;
  /** Maximum length of each attachment description, when advertised. */
  readonly descriptionLimit?: number;
}

/** A picture to upload with its unmodified accessibility description. */
export interface MastodonPicture {
  readonly file: File;
  readonly altText: string;
}

/** Text and optional pictures for an immediate, non-direct status. */
export interface MastodonSendOptions {
  readonly text: string;
  readonly spoilerText?: string;
  readonly visibility?: 'public' | 'unlisted' | 'private';
  readonly sensitive?: boolean;
  readonly language?: string;
  readonly pictures?: readonly MastodonPicture[];
}

/** Verification, validation or upload failed before the create request. */
export interface MastodonRefusal {
  outcome: 'refused';
  code: string;
  message: string;
  httpStatus?: number;
  limits?: MastodonInstanceLimits;
}

function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Project only the fields needed by callers. Never guess a missing status or picture limit. */
export function readLimits(instance: mastodon.v2.Instance): MastodonInstanceLimits | undefined {
  const status = instance?.configuration?.statuses;
  const media = instance?.configuration?.mediaAttachments;
  if (!status || !media) return;
  const { maxCharacters, charactersReservedPerUrl, maxMediaAttachments } = status;
  const { supportedMimeTypes, imageSizeLimit, videoSizeLimit, imageMatrixLimit } = media;
  // Newer instances advertise this field before the SDK includes it in its declarations.
  const descriptionLimit = 'descriptionLimit' in media ? media.descriptionLimit : undefined;
  if (
    !integer(maxCharacters) || maxCharacters === 0 ||
    !integer(charactersReservedPerUrl) || !integer(maxMediaAttachments) ||
    !integer(imageSizeLimit) ||
    !Array.isArray(supportedMimeTypes) ||
    !supportedMimeTypes.every(type => typeof type === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(type)) ||
    (videoSizeLimit !== undefined && !integer(videoSizeLimit)) ||
    (imageMatrixLimit !== undefined && !integer(imageMatrixLimit)) ||
    (descriptionLimit !== undefined && !integer(descriptionLimit))
  ) return;
  return {
    maxCharacters, charactersReservedPerUrl, maxMediaAttachments,
    supportedMimeTypes, imageSizeLimit, videoSizeLimit, imageMatrixLimit, descriptionLimit,
  };
}

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function graphemes(text: string): number {
  let count = 0;
  for (const _ of segmenter.segment(text)) count++;
  return count;
}

// https://github.com/mastodon/mastodon/blob/v4.5.0/app/models/account.rb#L72-L76
// https://github.com/mastodon/mastodon/blob/v4.5.0/app/lib/extractor.rb#L3-L42
// Ruby's POSIX word class includes letters, marks, numbers and connector punctuation.
const remoteMention = /(?<![=\/\p{L}\p{M}\p{N}\p{Pc}])(@[a-zA-Z0-9_]+(?:[.-]+[a-zA-Z0-9_]+)*)@([\p{L}\p{M}\p{N}\p{Pc}]+(?:[.-]+[\p{L}\p{M}\p{N}\p{Pc}]+)*)/gu;

function shortenMention(match: string, local: string, domain: string, offset: number, text: string): string {
  const end = offset + match.length;
  if (Array.from(domain).length > 253 || text.startsWith('://', end) || /[@＠]/u.test(text.charAt(end))) return match;
  return local;
}

// Mastodon delegates URL extraction to twitter-text, which includes any IDNA expansion.
// https://github.com/mastodon/mastodon/blob/v4.5.0/spec/validators/status_length_validator_spec.rb#L56-L81
// https://github.com/mastodon/mastodon/blob/v4.5.0/app/lib/extractor.rb#L3-L7
// https://github.com/twitter/twitter-text/blob/v3.1.0/rb/lib/twitter-text/extractor.rb#L337-L381
function extractableUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const { hostname, username, password } = new URL(value);
  if (username || password || !hostname.includes('.')) return false;
  const domain = value.slice(value.indexOf('://') + 3).split(/[/:?#]/, 1)[0];
  const expansion = Math.max(0, hostname.length - Array.from(domain).length);
  return Array.from(value).length + expansion <= 4096;
}

// https://github.com/mastodon/mastodon/blob/v4.5.0/app/validators/status_length_validator.rb#L18-L44
/** Count the warning literally. Only explicit status links get the instance's URL weight. */
export function countMastodonCharacters(
  text: string,
  limits: Pick<MastodonInstanceLimits, 'charactersReservedPerUrl'>,
  spoilerText = '',
): number {
  let links = 0;
  const body = text.replace(/(?<![a-z0-9@＠$#＃])https?:\/\/[^\s<>"“”]+/giu, token => {
    // Leave sentence punctuation and unmatched closing parentheses outside the link.
    let end = token.length;
    let balance = 0;
    for (const char of token) {
      if (char === '(') balance++;
      if (char === ')') balance--;
    }
    while (end > 0) {
      const last = token[end - 1];
      if (last === ')' && balance < 0) balance++;
      else if (!".,!?:;']}>…。，！？".includes(last)) break;
      end--;
    }
    const url = token.slice(0, end);
    if (!extractableUrl(url)) return token;
    links++;
    // Keep a placeholder when segmenting to preserve the link's grapheme boundaries.
    return 'x' + token.slice(end);
  });
  const local = body.replace(remoteMention, shortenMention);
  return graphemes(spoilerText + local) + links * (limits.charactersReservedPerUrl - 1);
}

/** Check the complete set before starting any media request. */
export async function validatePost(
  post: MastodonSendOptions,
  limits: MastodonInstanceLimits,
): Promise<MastodonRefusal | undefined> {
  const refuse = (code: string, message: string): MastodonRefusal => ({ outcome: 'refused', code, message, limits });
  const pictures = post.pictures ?? [];
  if (!post.text.trim() && !pictures.length) return refuse('empty_status', 'Supply text or a picture.');
  if (countMastodonCharacters(post.text, limits, post.spoilerText) > limits.maxCharacters) {
    return refuse('text_too_long', 'The status exceeds the current instance character limit.');
  }
  if (pictures.length > limits.maxMediaAttachments) {
    return refuse('too_many_pictures', 'The instance allows fewer attachments per status.');
  }
  for (const { file, altText } of pictures) {
    if (!(file instanceof File) || !file.type.startsWith('image/') || !limits.supportedMimeTypes.includes(file.type)) {
      return refuse('unsupported_type', 'Supply a picture with a MIME type accepted by the instance.');
    }
    // https://github.com/mastodon/mastodon/blob/v4.5.0/app/models/media_attachment.rb#L176-L204
    if (!file.size || file.size >= limits.imageSizeLimit) {
      return refuse('picture_too_large', 'The picture must be nonempty and below the instance byte limit.');
    }
    if (typeof altText !== 'string') return refuse('invalid_description', 'Supply alt text for each picture.');
    if (limits.descriptionLimit !== undefined && Array.from(altText).length > limits.descriptionLimit) {
      return refuse('description_too_long', 'The alt text exceeds the instance description limit.');
    }
    if (limits.imageMatrixLimit !== undefined) {
      try {
        const { width, height } = imageSize(new Uint8Array(await file.arrayBuffer()));
        if (width * height > limits.imageMatrixLimit) {
          return refuse('picture_too_large', 'The picture exceeds the instance pixel limit.');
        }
      } catch {
        return refuse('unreadable_picture', 'Could not verify the picture dimensions.');
      }
    }
  }
}
