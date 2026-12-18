import { open, type FileHandle } from 'node:fs/promises';
import { extname } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { record } from './postClient.js';

/** In-memory attachment or local file. A file's extension can supply its MIME type. */
export type TwitterPostMedia =
  | { bytes: Uint8Array; mimeType: string }
  | { filePath: string; mimeType?: string };

const types = new Map([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'], ['.gif', 'image/gif'], ['.bmp', 'image/bmp'],
  ['.tif', 'image/tiff'], ['.tiff', 'image/tiff'], ['.mp4', 'video/mp4'],
  ['.mov', 'video/quicktime'], ['.webm', 'video/webm'], ['.ts', 'video/mp2t'],
]);

// Base64 JSON chunks must be no larger than 4 MiB before encoding.
const chunkSize = 4 * 1024 * 1024;

interface UploadClient {
  post(path: string, body?: Record<string, string | number>): Promise<unknown>;
  status(id: string): Promise<unknown>;
  containsSecret(id: string): boolean;
}

/** Only numeric API ids may be used as URL segments or returned to a caller. */
export function validId(id: unknown, client: Pick<UploadClient, 'containsSecret'>): id is string {
  return typeof id === 'string' && /^[1-9][0-9]{0,18}$/.test(id) && !client.containsSecret(id);
}

function uploadData(value: unknown) {
  const body = record(value);
  const data = record(body?.data);
  if (!data || (body?.errors !== undefined && !(Array.isArray(body.errors) && !body.errors.length))) {
    throw new Error('Invalid media upload response');
  }
  return data;
}

async function waitForProcessing(client: UploadClient, id: string, finalized: unknown) {
  let data = uploadData(finalized);
  if (data.id !== id) throw new Error('Unexpected finalized media id');
  if (data.processing_info === undefined) return; // Synchronous image processing.

  const deadline = Date.now() + 10 * 60_000;
  for (let polls = 0; ; polls++) {
    const info = record(data.processing_info);
    if (info?.state === 'succeeded') return;
    if (info?.state !== 'pending' && info?.state !== 'in_progress') throw new Error('Media processing failed');
    const seconds = info.check_after_secs ?? 1;
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0 ||
        polls >= 120 || Date.now() + seconds * 1000 > deadline) {
      throw new Error('Media processing timed out');
    }
    await wait(seconds * 1000);
    data = uploadData(await client.status(id));
    if (data.id !== id) throw new Error('Unexpected media status id');
  }
}

/** Use the same v2 upload sequence for initialized SDK clients and isolated sends. */
export async function uploadTwitterMedia(client: UploadClient, media: TwitterPostMedia): Promise<string> {
  const mimeType = media.mimeType ?? ('filePath' in media ? types.get(extname(media.filePath).toLowerCase()) : undefined);
  if (!mimeType || !/^(image|video)\//.test(mimeType)) throw new Error('Media MIME type required');
  const category = mimeType === 'image/gif' ? 'tweet_gif' : mimeType.startsWith('video/') ? 'tweet_video' : 'tweet_image';
  let file: FileHandle | undefined;
  try {
    if ('filePath' in media) file = await open(media.filePath, 'r');
    const bytes = 'bytes' in media ? media.bytes : undefined;
    const size = file ? (await file.stat()).size : bytes?.byteLength;
    if (!size || size > 16 * 1024 ** 3) throw new Error('Invalid media size');
    const { id } = uploadData(await client.post('media/upload/initialize', {
      media_type: mimeType, media_category: category, total_bytes: size,
    }));
    if (!validId(id, client)) throw new Error('Invalid media id');

    const buffer = file ? Buffer.alloc(Math.min(size, chunkSize)) : Buffer.from(bytes!.buffer, bytes!.byteOffset, size);
    let offset = 0;
    for (let segment = 0; offset < size; segment++) {
      const length = Math.min(size - offset, chunkSize);
      const chunk = file ? buffer.subarray(0, length) : buffer.subarray(offset, offset + length);
      if (file) {
        let read = 0;
        while (read < length) {
          const { bytesRead } = await file.read(chunk, read, length - read, offset + read);
          if (!bytesRead) throw new Error('Incomplete media file');
          read += bytesRead;
        }
      }
      uploadData(await client.post(`media/upload/${id}/append`, {
        segment_index: segment, media: chunk.toString('base64'),
      }));
      offset += length;
    }

    await waitForProcessing(client, id, await client.post(`media/upload/${id}/finalize`));
    return id;
  } finally {
    await file?.close();
  }
}
