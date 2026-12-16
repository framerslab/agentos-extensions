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

/** A failure known to have happened before creation, or an explicit server rejection. */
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

/** Count the warning literally. Only explicit status links get the instance's URL weight. */
export function countMastodonCharacters(
  text: string,
  limits: Pick<MastodonInstanceLimits, 'charactersReservedPerUrl'>,
  spoilerText = '',
): number {
  let links = 0;
  const body = text.replace(/(?<![\p{L}\p{N}_@])https?:\/\/[^\s<>"“”]+/giu, token => {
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
    if (!URL.canParse(url) || !new URL(url).hostname.includes('.')) return token;
    links++;
    return token.slice(end);
  });
  // Remote mentions count only their local part.
  const local = body.replace(/(?<![\w@])(@[\w]+)@[\w.-]*\.[a-z]{2,}\b/gi, '$1');
  return graphemes(spoilerText + local) + links * limits.charactersReservedPerUrl;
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
    if (!file.size || file.size > limits.imageSizeLimit) {
      return refuse('picture_too_large', 'The picture must be nonempty and within the instance byte limit.');
    }
    if (typeof altText !== 'string') return refuse('invalid_description', 'Supply alt text for each picture.');
    if (limits.descriptionLimit !== undefined && graphemes(altText) > limits.descriptionLimit) {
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
