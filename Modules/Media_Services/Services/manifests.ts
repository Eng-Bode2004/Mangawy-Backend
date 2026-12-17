// Reads just enough of HLS playlists, DASH manifests and MP4 headers to know
// what a source really is (and to refuse HTML embed pages posing as video).
import type { QualityLevel, StreamProtocol } from '../../Content_Access_Services/Models';
import { toIso1 } from './packager';

export interface ManifestInfo {
  protocol: StreamProtocol;
  qualities: QualityLevel[];
  audioLanguages: string[];
  subtitleLanguages: string[];
}

export class NotAManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotAManifestError';
  }
}

const attr = (line: string, name: string) => {
  const m = line.match(new RegExp(`(?:^|[,:])${name}=("([^"]*)"|[^,]*)`));
  return m ? (m[2] ?? m[1] ?? '') : null;
};

const label = (height: number | null, bandwidth: number | null) => (height ? `${height}p` : bandwidth ? `${Math.round(bandwidth / 1000)}k` : 'auto');

function dedupeQualities(list: QualityLevel[]) {
  const seen = new Map<string, QualityLevel>();
  for (const q of list) {
    const prev = seen.get(q.label);
    if (!prev || (q.bandwidth ?? 0) > (prev.bandwidth ?? 0)) seen.set(q.label, q);
  }
  return [...seen.values()].sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.bandwidth ?? 0) - (a.bandwidth ?? 0));
}

export function parseHls(text: string): ManifestInfo {
  if (!text.trimStart().startsWith('#EXTM3U')) throw new NotAManifestError('Not an HLS playlist (no #EXTM3U header)');
  const lines = text.split(/\r?\n/);
  const qualities: QualityLevel[] = [];
  const audio = new Set<string>();
  const subs = new Set<string>();
  for (const line of lines) {
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const res = attr(line, 'RESOLUTION');
      const [w, h] = res ? res.split('x').map(Number) : [];
      const bandwidth = Number(attr(line, 'BANDWIDTH')) || null;
      qualities.push({ label: label(h ?? null, bandwidth), width: w ?? null, height: h ?? null, bandwidth });
    } else if (line.startsWith('#EXT-X-MEDIA:')) {
      const type = attr(line, 'TYPE');
      const lang = (attr(line, 'LANGUAGE') ?? '').toLowerCase();
      if (type === 'AUDIO' && lang) audio.add(lang);
      if (type === 'SUBTITLES' && lang) subs.add(lang);
    }
  }
  const isMedia = lines.some((l) => l.startsWith('#EXTINF'));
  if (!qualities.length && !isMedia) throw new NotAManifestError('HLS playlist lists no variants or segments');
  return { protocol: 'HLS', qualities: dedupeQualities(qualities), audioLanguages: [...audio], subtitleLanguages: [...subs] };
}

export function parseDash(text: string): ManifestInfo {
  if (!/<MPD[\s>]/.test(text)) throw new NotAManifestError('Not a DASH manifest (no <MPD> element)');
  const qualities: QualityLevel[] = [];
  const audio = new Set<string>();
  const subs = new Set<string>();
  for (const set of text.match(/<AdaptationSet[\s\S]*?<\/AdaptationSet>/g) ?? []) {
    const head = set.match(/<AdaptationSet[^>]*>/)?.[0] ?? '';
    const contentType = head.match(/contentType="([^"]+)"/)?.[1] ?? head.match(/mimeType="([^"/]+)/)?.[1] ?? '';
    const lang = toIso1(head.match(/\slang="([^"]+)"/)?.[1]);
    const reps = set.match(/<Representation[^>]*>/g) ?? [];
    const kind = contentType || (reps.join(' ').match(/mimeType="([^"/]+)/)?.[1] ?? '');
    if (kind === 'audio' && lang !== 'und') audio.add(lang);
    if (kind === 'text' && lang !== 'und') subs.add(lang);
    if (kind === 'video') {
      for (const r of reps) {
        const h = Number(r.match(/\sheight="(\d+)"/)?.[1]) || null;
        const w = Number(r.match(/\swidth="(\d+)"/)?.[1]) || null;
        const bw = Number(r.match(/\sbandwidth="(\d+)"/)?.[1]) || null;
        qualities.push({ label: label(h, bw), width: w, height: h, bandwidth: bw });
      }
    }
  }
  if (!qualities.length) throw new NotAManifestError('DASH manifest has no video representations');
  return { protocol: 'DASH', qualities: dedupeQualities(qualities), audioLanguages: [...audio], subtitleLanguages: [...subs] };
}

/** An MP4 file starts with an `ftyp` box. */
export function assertMp4(head: Uint8Array) {
  const tag = new TextDecoder().decode(head.subarray(4, 8));
  if (tag !== 'ftyp') throw new NotAManifestError('Not an MP4 file (no ftyp box)');
}

const decoder = new TextDecoder();

/** Probes the bytes of a source. Rejects HTML (embed pages) whatever the extension says. */
export function inspectSource(protocol: StreamProtocol, bytes: Uint8Array, contentType = ''): ManifestInfo {
  const start = decoder.decode(bytes.subarray(0, 512)).trimStart().toLowerCase();
  if (contentType.includes('text/html') || start.startsWith('<!doctype html') || start.startsWith('<html')) {
    throw new NotAManifestError('The source is a web page (embed/player page), not a video stream');
  }
  if (protocol === 'HLS') return parseHls(decoder.decode(bytes));
  if (protocol === 'DASH') return parseDash(decoder.decode(bytes));
  if (protocol === 'MP4') {
    assertMp4(bytes);
    return { protocol, qualities: [], audioLanguages: [], subtitleLanguages: [] };
  }
  throw new NotAManifestError(`Protocol ${protocol} cannot be played`);
}

export const MIME_TYPES: Record<StreamProtocol, string> = {
  HLS: 'application/x-mpegurl',
  DASH: 'application/dash+xml',
  MP4: 'video/mp4',
  EMBED: 'text/html',
  OTHER: 'application/octet-stream',
};
