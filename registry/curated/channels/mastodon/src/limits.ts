import { imageSize } from 'image-size';
import type { mastodon } from 'masto';
import { graphemeClusters } from './clusters.js';
import { countableText } from './links.js';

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

/**
 * No status was created: verification, validation or an upload failed before the create
 * request, or the instance answered the create with 401 or with a 422 Mastodon gives only
 * before it saves a status. Any other 422 is unknown. The message is the package's own wording,
 * never text from the server.
 */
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

// Rails String#blank?: only White_Space characters.
// https://github.com/rails/rails/blob/v8.0.3/activesupport/lib/active_support/core_ext/object/blank.rb#L136-L159
function blank(text: string): boolean {
  return /^\p{White_Space}*$/u.test(text);
}

// Ruby String#strip removes NUL, tab, line feed, vertical tab, form feed, carriage return and space
// from both ends (lstrip_offset and rstrip_offset, https://github.com/ruby/ruby/blob/v3_4_7/string.c#L10224-L10332).
// An index scan, so a long inner run of spaces costs linear time.
const RUBY_SPACE = new Set(['\0', '\t', '\n', '\v', '\f', '\r', ' ']);
function rubyStrip(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && RUBY_SPACE.has(text[start])) start++;
  while (end > start && RUBY_SPACE.has(text[end - 1])) end--;
  return text.slice(start, end);
}

/**
 * The text and content warning Mastodon validates. A blank status with a content warning takes
 * the warning as its text (https://github.com/mastodon/mastodon/blob/v4.5.0/app/services/post_status_service.rb#L69),
 * and both are stripped before validation (https://github.com/mastodon/mastodon/blob/v4.5.0/app/models/status.rb#L149
 * and L429-L432). The text sent is not changed.
 */
function validatedText(text: string, spoilerText = ''): { text: string; spoilerText: string } {
  if (blank(text) && !blank(spoilerText)) return { text: rubyStrip(spoilerText), spoilerText: '' };
  return { text: rubyStrip(text), spoilerText: rubyStrip(spoilerText) };
}

// https://github.com/mastodon/mastodon/blob/v4.5.0/app/validators/status_length_validator.rb#L16-L26
/**
 * Count a status the way Mastodon does: Unicode 15.0 grapheme clusters of the content warning
 * followed by the text, both stripped, with each link Mastodon extracts at the instance's URL
 * weight and each remote mention as its local part. A content warning on a blank status counts
 * as the text. Where the count could differ from Mastodon's (the runtime's Unicode version, or a
 * domain IDNA 2003 and UTS 46 judge differently), the larger count is returned.
 */
export function countMastodonCharacters(
  text: string,
  limits: Pick<MastodonInstanceLimits, 'charactersReservedPerUrl'>,
  spoilerText = '',
): number {
  const validated = validatedText(text, spoilerText);
  const { parts, links, charge } = countableText(validated.text, limits.charactersReservedPerUrl);
  // The content warning comes before the text, and each part is counted alone. Each placeholder
  // link adds the rest of its weight, and each uncertain link its charge.
  const clusters = parts.reduce((sum, part, index) => sum + graphemeClusters(index ? part : validated.spoilerText + part), 0);
  return clusters + links * (limits.charactersReservedPerUrl - 1) + charge;
}

// Format signatures of the pictures Mastodon accepts:
// https://github.com/mastodon/mastodon/blob/v4.5.0/app/models/media_attachment.rb#L60
// PNG https://www.w3.org/TR/png-3/#5PNG-file-signature
// GIF https://www.w3.org/Graphics/GIF/spec-gif89a.txt (header block)
// JPEG starts with the SOI marker FF D8 and another marker, https://www.w3.org/Graphics/JPEG/itu-t81.pdf (Table B.1)
// WebP https://developers.google.com/speed/webp/docs/riff_container
// HEIF and AVIF brands as image-size 2.0.3 maps them (dist/esm/types/heif.js in
// https://registry.npmjs.org/image-size/-/image-size-2.0.3.tgz)
const HEIF_BRANDS: Record<string, string> = {
  avif: 'image/avif', heic: 'image/heic', heix: 'image/heic', hevc: 'image/heic', hevx: 'image/heic',
  mif1: 'image/heif', msf1: 'image/heif',
};

/** The picture format the bytes hold, as a MIME type, or undefined for anything else. */
export function pictureType(bytes: Uint8Array): string | undefined {
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  if (ascii(0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png';
  if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') return 'image/gif';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  const brand = ascii(8, 12);
  if (ascii(4, 8) === 'ftyp' && Object.hasOwn(HEIF_BRANDS, brand)) return HEIF_BRANDS[brand];
}

// The format image-size reports for each MIME type, to check that it read the same picture.
function sizedAs(type: string, mime: string): boolean {
  const formats: Record<string, string> = { png: 'image/png', gif: 'image/gif', jpg: 'image/jpeg', webp: 'image/webp' };
  const format = Object.hasOwn(formats, type) ? formats[type] : Object.hasOwn(HEIF_BRANDS, type) ? HEIF_BRANDS[type] : '';
  return format === mime;
}

function readSize(bytes: Uint8Array) {
  try {
    return imageSize(bytes);
  } catch {
    return undefined;
  }
}

/** Check the complete set before starting any media request. */
export async function validatePost(
  post: MastodonSendOptions,
  limits: MastodonInstanceLimits,
): Promise<MastodonRefusal | undefined> {
  const refuse = (code: string, message: string): MastodonRefusal => ({ outcome: 'refused', code, message, limits });
  const pictures = post.pictures ?? [];
  // https://github.com/mastodon/mastodon/blob/v4.5.0/app/models/status.rb#L105 requires text without media.
  if (blank(validatedText(post.text, post.spoilerText).text) && !pictures.length) {
    return refuse('empty_status', 'Supply text, a content warning or a picture.');
  }
  if (countMastodonCharacters(post.text, limits, post.spoilerText) > limits.maxCharacters) {
    return refuse('text_too_long', 'The status exceeds the current instance character limit.');
  }
  if (pictures.length > limits.maxMediaAttachments) {
    return refuse('too_many_pictures', 'The instance allows fewer attachments per status.');
  }
  for (const { file, altText } of pictures) {
    // Media type names are case-insensitive (https://www.rfc-editor.org/rfc/rfc6838#section-4.2).
    const type = file instanceof File ? file.type.toLowerCase() : '';
    if (!type.startsWith('image/') || !limits.supportedMimeTypes.some(supported => supported.toLowerCase() === type)) {
      return refuse('unsupported_type', 'Supply a picture with a MIME type accepted by the instance.');
    }
    // https://github.com/mastodon/mastodon/blob/v4.5.0/app/models/media_attachment.rb#L176-L204
    if (!file.size || file.size >= limits.imageSizeLimit) {
      return refuse('picture_too_large', 'The picture must be nonempty and below the instance byte limit.');
    }
    if (typeof altText !== 'string') return refuse('invalid_description', 'Supply alt text for each picture.');
    // Mastodon measures the description in code points, media_attachment.rb#L204 at v4.5.0.
    if (limits.descriptionLimit !== undefined && Array.from(altText).length > limits.descriptionLimit) {
      return refuse('description_too_long', 'The alt text exceeds the instance description limit.');
    }
    // Read the format from the bytes. The declared type is only a claim.
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (pictureType(bytes) !== type) {
      return refuse('type_mismatch', 'The picture bytes do not match its declared type.');
    }
    const size = readSize(bytes);
    // A PNG header can declare zero width or height. Mastodon cannot use such a picture.
    if (!size?.type || !sizedAs(size.type, type) || !(size.width! > 0) || !(size.height! > 0)) {
      return refuse('unreadable_picture', 'Could not read the picture dimensions.');
    }
    if (limits.imageMatrixLimit !== undefined && size.width * size.height > limits.imageMatrixLimit) {
      return refuse('picture_too_large', 'The picture exceeds the instance pixel limit.');
    }
  }
}
