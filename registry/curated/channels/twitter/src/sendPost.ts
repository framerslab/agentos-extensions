import { parseTweet } from 'twitter-text';
import { postClient, PostRefusal, record, type TwitterPostCredentials } from './postClient.js';
import { uploadTwitterMedia, validId, type TwitterPostMedia } from './media.js';

/** One standalone post. Supply a stable key for this exact version. */
export interface TwitterPost {
  text: string;
  idempotencyKey: string;
  madeWithAI?: boolean;
  paidPartnership?: boolean;
  media?: readonly TwitterPostMedia[];
}

/** Unknown means a create may have succeeded. Never retry it automatically. */
export type TwitterPostOutcome =
  | { outcome: 'confirmed'; id: string; url: string }
  | { outcome: 'refused'; code: string | number; title: string }
  | { outcome: 'unknown' };

/** Count normalized text using X's weighted ranges, emoji sequences and 23-character URLs. */
export function weightedTweetLength(text: string): number {
  return parseTweet(text).weightedLength;
}

/** Send once using only the supplied user credentials. */
export async function sendPost(credentials: TwitterPostCredentials, post: TwitterPost): Promise<TwitterPostOutcome> {
  let creating = false;
  try {
    const client = postClient(credentials);
    const { text, idempotencyKey, madeWithAI, paidPartnership, media = [] } = post;
    if (typeof idempotencyKey !== 'string' || !/^[!-~]{1,255}$/.test(idempotencyKey)) {
      throw new PostRefusal('invalid_key', 'Use 1 to 255 printable ASCII characters without spaces');
    }
    if (typeof text !== 'string' || !Array.isArray(media) || media.length > 4 || (!text.trim() && !media.length)
        || (madeWithAI !== undefined && typeof madeWithAI !== 'boolean')
        || (paidPartnership !== undefined && typeof paidPartnership !== 'boolean')) {
      throw new PostRefusal('invalid_post', 'Invalid post');
    }
    if (weightedTweetLength(text) > 280) throw new PostRefusal('text_too_long', 'Post exceeds 280 weighted characters');

    const upload = async (path: string, method: 'POST' | 'GET', body?: object) => {
      const reply = await client.send(path, method, body);
      if (reply.status !== 200) throw new Error('Media upload failed');
      return reply.body;
    };
    const mediaIds: string[] = [];
    for (const item of media) {
      mediaIds.push(await uploadTwitterMedia({
        post: (path, body) => upload(path, 'POST', body),
        status: id => upload('media/upload?command=STATUS&media_id=' + id, 'GET'),
        containsSecret: client.containsSecret,
      }, item));
    }

    creating = true;
    const { status, body } = await client.send('tweets', 'POST', {
      text, made_with_ai: madeWithAI, paid_partnership: paidPartnership,
      media: mediaIds.length ? { media_ids: mediaIds } : undefined,
    }, idempotencyKey);
    const id = record(body?.data)?.id;
    const errors = body?.errors;
    if (status === 201 && validId(id, client) &&
        (errors === undefined || (Array.isArray(errors) && errors.length === 0))) {
      return { outcome: 'confirmed', id, url: 'https://x.com/i/status/' + id };
    }
    return { outcome: 'unknown' };
  } catch (error) {
    if (error instanceof PostRefusal) return { outcome: 'refused', code: error.code, title: error.title };
    if (creating) return { outcome: 'unknown' };
    return { outcome: 'refused', code: 'media_failed', title: 'Could not prepare post media' };
  }
}
