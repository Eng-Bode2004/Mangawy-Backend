// Videos kept in the storage bucket while they wait to be converted, for
// servers whose own disk is too small for them (Thalmet gives a service about
// 64 MB). The file is stored as numbered chunk objects (media/_incoming/<id>/…),
// which arrive in any order and survive a redeploy. ffmpeg reads the file
// through a small HTTP endpoint on 127.0.0.1 that answers byte ranges from those
// chunks, so it can seek like in a local file without the file being on disk.
import { createHash } from 'node:crypto';
import { env } from '../../../../config/env';
import { logger } from '../../../../infrastructure/observability';
import type { IVideoUpload } from '../../Models';
import { bucketKey, deleteFromStorage, freeBytes, mediaRoot, objectStorageConfigured, objectStorageProvider, s3Client } from '../storage';

const log = logger('upload-staging');
const PREFIX = '_incoming';
type Staged = Pick<IVideoUpload, '_id' | 'size_bytes' | 'chunk_size' | 'total_chunks'>;

/** Where a new upload of this size waits for processing. */
export async function chooseStaging(sizeBytes: number): Promise<'DISK' | 'STORAGE'> {
  const mode = env.uploads.staging;
  if (mode === 'disk' || !objectStorageConfigured()) return 'DISK';
  if (mode === 'storage') return 'STORAGE';
  // Same estimate as assertRoomFor: the file plus its converted qualities.
  const free = await freeBytes(mediaRoot());
  return free > 0 && free < sizeBytes * 2 + 200 * 1024 ** 2 ? 'STORAGE' : 'DISK';
}

export const chunkKey = (id: string, index: number) => `${PREFIX}/${id}/${String(index).padStart(6, '0')}`;

export async function putChunk(id: string, index: number, body: Uint8Array) {
  await s3Client().write(bucketKey(chunkKey(id, index)), body, { type: 'application/octet-stream' });
}

/** Bytes [from, to) of one chunk, tried three times (a storage hiccup should not fail a long conversion). */
async function readChunk(id: string, index: number, from: number, to: number): Promise<Uint8Array> {
  for (let attempt = 1; ; attempt++) {
    try {
      const buf = new Uint8Array(await s3Client().file(bucketKey(chunkKey(id, index))).slice(from, to).arrayBuffer());
      if (buf.length !== to - from) throw new Error(`chunk ${index}: got ${buf.length} of ${to - from} bytes`);
      return buf;
    } catch (e) {
      if (attempt >= 3) throw e;
      await Bun.sleep(1000 * attempt);
    }
  }
}

/** Chunks fetched ahead of the reader: one storage request at a time is far slower than the bucket. */
const READ_AHEAD = 4;

/** Bytes [start, end] (inclusive) of the staged file, chunk by chunk, a few chunks fetched ahead. */
async function* readRange(u: Staged, start: number, end: number) {
  const pieces: { i: number; from: number; to: number }[] = [];
  for (let pos = start; pos <= end; ) {
    const i = Math.floor(pos / u.chunk_size);
    const chunkStart = i * u.chunk_size;
    const until = Math.min(end, chunkStart + u.chunk_size - 1);
    pieces.push({ i, from: pos - chunkStart, to: until - chunkStart + 1 });
    pos = until + 1;
  }
  const inFlight: Promise<Uint8Array>[] = [];
  let next = 0;
  while (next < pieces.length || inFlight.length) {
    while (inFlight.length < READ_AHEAD && next < pieces.length) {
      const p = pieces[next++]!;
      const read = readChunk(u._id, p.i, p.from, p.to);
      // Not unhandled if the reader stops before reaching it.
      read.catch(() => undefined);
      inFlight.push(read);
    }
    yield await inFlight.shift()!;
  }
}

export async function stagedHead(u: Staged, bytes: number) {
  const parts: Uint8Array[] = [];
  for await (const p of readRange(u, 0, Math.min(bytes, u.size_bytes) - 1)) parts.push(p);
  return Buffer.concat(parts);
}

export async function stagedSha256(u: Staged, signal: AbortSignal) {
  const hash = createHash('sha256');
  for await (const p of readRange(u, 0, u.size_bytes - 1)) {
    signal.throwIfAborted();
    hash.update(p);
  }
  return hash.digest('hex');
}

/** Is the first chunk still in the bucket? */
export const stagedExists = async (u: Staged) => s3Client().file(bucketKey(chunkKey(u._id, 0))).exists();

export async function deleteStaged(id: string) {
  await deleteFromStorage(await objectStorageProvider(), `${PREFIX}/${id}`, { visibility: 'RESTRICTED', folder: true });
}

/** Upload ids with chunks in the bucket (for the cleanup job). */
export async function stagedIds(): Promise<string[]> {
  const ids = new Set<string>();
  let startAfter: string | undefined;
  for (let page = 0; page < 20; page++) {
    const r = await s3Client().list({ prefix: `${bucketKey(PREFIX)}/`, maxKeys: 1000, ...(startAfter ? { startAfter } : {}) });
    const keys = (r.contents ?? []).map((c) => c.key);
    for (const k of keys) ids.add(k.split('/')[2]!);
    if (!r.isTruncated || !keys.length) break;
    startAfter = keys[keys.length - 1];
  }
  return [...ids].filter(Boolean);
}

// ── Local reader for ffmpeg ────────────────────────────────────────────

/** An open file, and what to wait for before each chunk is handed to ffmpeg. */
const open = new Map<string, Staged & { gate?: () => Promise<void> }>();
let server: ReturnType<typeof Bun.serve> | null = null;

function reader() {
  return (server ??= Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    idleTimeout: 120,
    fetch(req) {
      const u = open.get(new URL(req.url).pathname.slice(1));
      if (!u) return new Response('Not found', { status: 404 });
      const size = u.size_bytes;
      const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('range') ?? '');
      let start = 0;
      let end = size - 1;
      if (m) {
        if (m[1]) {
          start = Number(m[1]);
          if (m[2]) end = Math.min(Number(m[2]), size - 1);
        } else if (m[2]) start = Math.max(0, size - Number(m[2]));
        if (start >= size || start > end) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
      }
      const headers: Record<string, string> = { 'accept-ranges': 'bytes', 'content-length': String(end - start + 1), 'content-type': 'application/octet-stream' };
      if (m) headers['content-range'] = `bytes ${start}-${end}/${size}`;
      if (req.method === 'HEAD') return new Response(null, { status: m ? 206 : 200, headers });
      const parts = readRange(u, start, end);
      // ffmpeg closes a connection whenever it jumps elsewhere in the file: not an error.
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        async pull(ctrl) {
          try {
            await u.gate?.();
            const next = await parts.next();
            if (cancelled) return;
            if (next.done) ctrl.close();
            else ctrl.enqueue(next.value);
          } catch (e) {
            if (cancelled) return;
            log.warn('Reading the staged video failed', { uploadId: u._id, error: (e as Error).message });
            ctrl.error(e);
          }
        },
        cancel() {
          cancelled = true;
          void parts.return(undefined).catch(() => undefined);
        },
      });
      return new Response(body, { status: m ? 206 : 200, headers });
    },
  }));
}

/**
 * A URL ffmpeg/ffprobe can read the staged file from, until `close()`.
 * `throttle(wait)`: ffmpeg gets the next chunk only once `wait()` resolves (lets
 * the server's small disk empty before ffmpeg writes more).
 */
export function openStaged(u: Staged) {
  const token = crypto.randomUUID();
  const entry: Staged & { gate?: () => Promise<void> } = { _id: u._id, size_bytes: u.size_bytes, chunk_size: u.chunk_size, total_chunks: u.total_chunks };
  open.set(token, entry);
  return {
    url: `http://127.0.0.1:${reader().port}/${token}`,
    close: () => void open.delete(token),
    throttle: (wait: () => Promise<void>) => {
      entry.gate = wait;
    },
  };
}
