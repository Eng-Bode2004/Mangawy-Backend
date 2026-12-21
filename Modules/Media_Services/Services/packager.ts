// Turns a source video into streamable packages with ffmpeg:
// HLS (fMP4 segments, several qualities, one audio rendition per language),
// DASH (same ladder) and a progressive MP4. Needs ffmpeg + ffprobe on PATH
// (or FFMPEG_PATH / FFPROBE_PATH). Runs where media is ingested, not per request.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';

export interface Rung {
  height: number;
  videoKbps: number;
}

export const DEFAULT_LADDER: Rung[] = [
  { height: 360, videoKbps: 800 },
  { height: 720, videoKbps: 2500 },
];

export interface ProbeResult {
  durationSeconds: number;
  width: number;
  height: number;
  /** One entry per audio stream, in order; ISO 639-1 where known. */
  audioLanguages: string[];
  videoCodec: string;
  pixFmt: string;
  profile: string;
  /** Whole file (video + audio), kbit/s; 0 when unknown. */
  bitrateKbps: number;
}

/** x264 speed for the qualities that have to be encoded (FFMPEG_PRESET). */
const preset = () => process.env.FFMPEG_PRESET || 'superfast';

/**
 * Can the source picture go into the stream as it is (no re-encoding)? Browsers
 * and phones play 8-bit 4:2:0 H.264, which is what most anime files are. HEVC,
 * 10-bit and heavy files are encoded. UPLOAD_COPY_VIDEO=0 turns this off;
 * UPLOAD_COPY_MAX_KBPS (default 7500) is the heaviest file kept as it is: a copy
 * takes as much storage as the file, and above that the encoded qualities are smaller.
 */
export function canCopyVideo(info: Pick<ProbeResult, 'videoCodec' | 'pixFmt' | 'profile' | 'bitrateKbps'>) {
  if (process.env.UPLOAD_COPY_VIDEO === '0') return false;
  const maxKbps = Number(process.env.UPLOAD_COPY_MAX_KBPS || 7500);
  return (
    info.videoCodec === 'h264' &&
    ['yuv420p', 'yuvj420p'].includes(info.pixFmt) &&
    !/10|4:2:2|4:4:4/i.test(info.profile) &&
    (!info.bitrateKbps || info.bitrateKbps <= maxKbps)
  );
}

/** Smaller qualities made next to a copied source (UPLOAD_COPY_EXTRA_HEIGHTS, default 360). */
function copyExtras(sourceHeight: number, ladder: Rung[]): Rung[] {
  const heights = (process.env.UPLOAD_COPY_EXTRA_HEIGHTS ?? '360').split(',').map((s) => Number(s.trim())).filter((h) => h > 0);
  return heights
    .filter((h) => h < sourceHeight)
    .sort((a, b) => a - b)
    .map((h) => ladder.find((r) => r.height === h) ?? { height: h, videoKbps: Math.round(h * 2.2) });
}

/** Starting a process can fail briefly when the machine is short of memory; try a few times. */
function spawnWithRetry(argv: string[]) {
  for (let attempt = 1; ; attempt++) {
    try {
      return Bun.spawn(argv, { stdout: 'pipe', stderr: 'pipe' });
    } catch (e) {
      if (attempt >= 5 || (e as { code?: string }).code === 'ENOENT') throw e;
      Bun.sleepSync(400 * attempt);
    }
  }
}

async function run(cmd: string, args: string[]): Promise<string> {
  // FFMPEG_THREADS caps encoder threads (x264 memory grows with threads) on small servers.
  const threads = Number(process.env.FFMPEG_THREADS ?? 0);
  if (cmd === FFMPEG && threads > 0 && args.length > 1) args = [...args.slice(0, -1), '-threads', String(threads), args[args.length - 1]!];
  const proc = spawnWithRetry([cmd, ...args]);
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`${path.basename(cmd)} exited with ${code}: ${err.split('\n').slice(-8).join('\n')}`);
  return out;
}

export async function ffmpegAvailable(): Promise<boolean> {
  try {
    await run(FFMPEG, ['-version']);
    await run(FFPROBE, ['-version']);
    return true;
  } catch {
    return false;
  }
}

const ISO3_TO_1: Record<string, string> = { jpn: 'ja', ara: 'ar', eng: 'en', fre: 'fr', fra: 'fr', spa: 'es', chi: 'zh', zho: 'zh', kor: 'ko', ger: 'de', deu: 'de' };
const ISO1_TO_3: Record<string, string> = Object.fromEntries(Object.entries(ISO3_TO_1).filter(([k]) => !['fre', 'chi', 'ger'].includes(k)).map(([k, v]) => [v, k]));
/** Containers store ISO 639-2 codes. */
export const toIso3 = (lang: string) => (lang.length === 3 ? lang : (ISO1_TO_3[lang] ?? 'und'));
export const toIso1 = (lang: string | undefined) => {
  const l = (lang ?? '').toLowerCase();
  if (!l || l === 'und') return 'und';
  return l.length === 2 ? l : (ISO3_TO_1[l] ?? l);
};

export async function probe(file: string): Promise<ProbeResult> {
  const json = JSON.parse(await run(FFPROBE, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file])) as {
    streams: { codec_type: string; codec_name?: string; pix_fmt?: string; profile?: string; width?: number; height?: number; disposition?: { attached_pic?: number }; tags?: { language?: string } }[];
    format: { duration?: string; bit_rate?: string };
  };
  const video = json.streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic) ?? json.streams.find((s) => s.codec_type === 'video');
  if (!video) throw new Error('The file has no video stream');
  return {
    durationSeconds: Math.round(Number(json.format.duration ?? 0)),
    width: video.width ?? 0,
    height: video.height ?? 0,
    audioLanguages: json.streams.filter((s) => s.codec_type === 'audio').map((s) => toIso1(s.tags?.language)),
    videoCodec: video.codec_name ?? 'unknown',
    pixFmt: video.pix_fmt ?? 'unknown',
    profile: video.profile ?? '',
    bitrateKbps: Math.round((Number(json.format.bit_rate) || 0) / 1000),
  };
}

function ladderFor(sourceHeight: number, ladder: Rung[]) {
  const usable = ladder.filter((r) => r.height <= sourceHeight);
  return usable.length ? usable : [ladder[0]!];
}

/** The video outputs, smallest first: encoded qualities, then (when copied) the source as it is. */
interface VideoPlan {
  encoded: Rung[];
  copy: boolean;
}

export function videoPlan(info: ProbeResult, ladder: Rung[], allowCopy: boolean): VideoPlan {
  if (!allowCopy) return { encoded: ladderFor(info.height, ladder), copy: false };
  if (canCopyVideo(info)) return { encoded: copyExtras(info.height, ladder), copy: true };
  // Copyable but too heavy: the same qualities, the top one encoded at the ladder's
  // bitrate (smaller than the file, and one encode fewer than the full ladder).
  if (canCopyVideo({ ...info, bitrateKbps: 0 })) {
    const top = ladderFor(info.height, ladder).reduce((a, b) => (b.height > a.height ? b : a));
    return { encoded: [...copyExtras(top.height, ladder), top], copy: false };
  }
  return { encoded: ladderFor(info.height, ladder), copy: false };
}

function videoArgs(plan: VideoPlan) {
  const { encoded, copy } = plan;
  const args: string[] = [];
  if (encoded.length) {
    const split = encoded.length > 1 ? `[0:v:0]split=${encoded.length}${encoded.map((_, i) => `[s${i}]`).join('')};` : '[0:v:0]null[s0];';
    const scales = encoded.map((r, i) => `[s${i}]scale=-2:${r.height},format=yuv420p[v${i}]`).join(';');
    args.push('-filter_complex', split + scales);
  }
  encoded.forEach((r, i) => {
    args.push('-map', `[v${i}]`, `-c:v:${i}`, 'libx264', `-preset:v:${i}`, preset(), `-profile:v:${i}`, 'main');
    args.push(`-b:v:${i}`, `${r.videoKbps}k`, `-maxrate:v:${i}`, `${Math.round(r.videoKbps * 1.07)}k`, `-bufsize:v:${i}`, `${r.videoKbps * 1.5}k`, `-sc_threshold:v:${i}`, '0');
    // Next to a copied source, key frames follow the source's so all qualities cut at the same moments.
    if (copy) args.push(`-force_key_frames:v:${i}`, 'source', `-g:v:${i}`, '600');
    else args.push(`-g:v:${i}`, '48', `-keyint_min:v:${i}`, '48');
  });
  if (copy) args.push('-map', '0:v:0', `-c:v:${encoded.length}`, 'copy');
  return args;
}

/**
 * Some ffmpeg versions leave a copied quality out of master.m3u8 (or give it no
 * bandwidth) when the source file does not state its bitrate. Puts it back, with
 * the bandwidth estimated from the whole file.
 */
export async function ensureCopiedVariant(manifest: string, name: string, info: ProbeResult) {
  let text = await readFile(manifest, 'utf8').catch(() => '');
  if (!text) return;
  const bandwidth = Math.max(1, info.bitrateKbps) * 1000;
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.trim() === `${name}/index.m3u8`);
  if (at > 0 && lines[at - 1]!.startsWith('#EXT-X-STREAM-INF:')) {
    const inf = lines[at - 1]!;
    // Not AVERAGE-BANDWIDTH.
    const bw = /([:,])BANDWIDTH=(\d+)/.exec(inf);
    if (bw && Number(bw[2]) > 0) return;
    lines[at - 1] = bw ? inf.replace(bw[0], `${bw[1]}BANDWIDTH=${bandwidth}`) : inf.replace('#EXT-X-STREAM-INF:', `#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},`);
    text = lines.join('\n');
  } else {
    const audio = /AUDIO="([^"]+)"/.exec(text)?.[1];
    text = `${text.trimEnd()}\n#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},RESOLUTION=${info.width}x${info.height}${audio ? `,AUDIO="${audio}"` : ''}\n${name}/index.m3u8\n`;
  }
  await writeFile(manifest, text);
}

/** HLS package: <outDir>/master.m3u8 + one folder per rendition. */
export async function packageHls(input: string, outDir: string, opts: { ladder?: Rung[]; audioLanguages: string[]; copyVideo?: boolean }) {
  const info = await probe(input);
  const plan = videoPlan(info, opts.ladder ?? DEFAULT_LADDER, opts.copyVideo ?? true);
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  const audio = opts.audioLanguages.length ? opts.audioLanguages : info.audioLanguages;
  const args = ['-y', '-v', 'error', '-i', input, ...videoArgs(plan)];
  audio.forEach((_, i) => args.push('-map', `0:a:${i}`));
  args.push('-c:a', 'aac', '-b:a', '128k', '-ac', '2');
  const heights = [...plan.encoded.map((r) => r.height), ...(plan.copy ? [info.height] : [])];
  // Two outputs of the same height (an odd source height) need different folder names.
  const names = heights.map((h, i) => (heights.indexOf(h) === i ? `${h}p` : `${h}p_${i}`));
  const map = [
    ...names.map((n, i) => `v:${i},agroup:aud,name:${n}`),
    ...audio.map((lang, i) => `a:${i},agroup:aud,language:${lang},name:audio_${lang}_${i}${i === 0 ? ',default:yes' : ''}`),
  ].join(' ');
  args.push(
    '-f', 'hls', '-hls_time', '4', '-hls_playlist_type', 'vod', '-hls_segment_type', 'fmp4', '-hls_flags', 'independent_segments',
    '-hls_fmp4_init_filename', 'init.mp4', '-master_pl_name', 'master.m3u8', '-var_stream_map', map,
    '-hls_segment_filename', `${outDir.replaceAll('\\', '/')}/%v/seg_%03d.m4s`, `${outDir.replaceAll('\\', '/')}/%v/index.m3u8`,
  );
  await run(FFMPEG, args);
  const manifest = path.join(outDir, 'master.m3u8');
  if (plan.copy) await ensureCopiedVariant(manifest, names[names.length - 1]!, info);
  return { manifest, info, rungs: heights, audio, copiedVideo: plan.copy };
}

/** DASH package: <outDir>/manifest.mpd, one adaptation set per audio language. */
export async function packageDash(input: string, outDir: string, opts: { ladder?: Rung[]; audioLanguages: string[] }) {
  const info = await probe(input);
  const rungs = ladderFor(info.height, opts.ladder ?? DEFAULT_LADDER);
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  const audio = opts.audioLanguages.length ? opts.audioLanguages : info.audioLanguages;
  const args = ['-y', '-v', 'error', '-i', input, ...videoArgs({ encoded: rungs, copy: false })];
  audio.forEach((_, i) => args.push('-map', `0:a:${i}`));
  args.push('-c:a', 'aac', '-b:a', '128k', '-ac', '2');
  audio.forEach((lang, i) => args.push(`-metadata:s:${rungs.length + i}`, `language=${toIso3(lang)}`));
  const sets = ['id=0,streams=v', ...audio.map((_, i) => `id=${i + 1},streams=${rungs.length + i}`)].join(' ');
  args.push('-f', 'dash', '-seg_duration', '4', '-use_template', '1', '-use_timeline', '1', '-adaptation_sets', sets, `${outDir.replaceAll('\\', '/')}/manifest.mpd`);
  await run(FFMPEG, args);
  return { manifest: path.join(outDir, 'manifest.mpd'), info, rungs, audio };
}

/** Progressive MP4 (first audio track), fast-start for streaming. A playable H.264 source keeps its picture as it is. */
export async function packageMp4(input: string, outFile: string, height = 720, opts: { copyVideo?: boolean } = {}) {
  await mkdir(path.dirname(outFile), { recursive: true });
  const copy = (opts.copyVideo ?? true) && canCopyVideo(await probe(input));
  const video = copy ? ['-c:v', 'copy'] : ['-vf', `scale=-2:'min(${height},ih)'`, '-c:v', 'libx264', '-preset', preset(), '-pix_fmt', 'yuv420p'];
  await run(FFMPEG, ['-y', '-v', 'error', '-i', input, '-map', '0:v:0', '-map', '0:a:0?', ...video, '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', outFile]);
  return { file: outFile, info: await probe(outFile) };
}

/**
 * Mangawy's own test signal (colour bars + a moving clock, one tone per audio
 * language). Original content Mangawy owns, used to prove the pipeline end to end.
 */
export async function generateTestSignal(outFile: string, opts: { seconds: number; hue?: number; audioLanguages?: string[] }) {
  await mkdir(path.dirname(outFile), { recursive: true });
  const langs = opts.audioLanguages ?? ['ja', 'ar'];
  const args = ['-y', '-v', 'error', '-f', 'lavfi', '-i', `testsrc2=size=1280x720:rate=24:duration=${opts.seconds}`];
  langs.forEach((_, i) => args.push('-f', 'lavfi', '-i', `sine=frequency=${330 + i * 220}:sample_rate=48000:duration=${opts.seconds}`));
  args.push('-map', '0:v');
  langs.forEach((_, i) => args.push('-map', `${i + 1}:a`));
  // A key frame every 2 s, like real episodes, so a copied picture cuts into 4 s segments.
  args.push('-vf', `hue=h=${opts.hue ?? 0}`, '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-g', '48', '-c:a', 'aac', '-b:a', '96k');
  langs.forEach((lang, i) => args.push(`-metadata:s:a:${i}`, `language=${toIso3(lang)}`));
  args.push(outFile);
  await run(FFMPEG, args);
  return outFile;
}

/** SRT → WebVTT (browsers play VTT). */
export function srtToVtt(srt: string): string {
  return 'WEBVTT\n\n' + srt.replace(/\r/g, '').replace(/^\d+\n(?=\d\d:)/gm, '').replace(/(\d\d:\d\d:\d\d),(\d{3})/g, '$1.$2').trim() + '\n';
}

export interface DetailedProbe extends ProbeResult {
  container: string;
  bitrate: number | null;
  sizeBytes: number | null;
  videoCodec: string;
  frameRate: number | null;
  audio: { index: number; codec: string; language: string; channels: number | null; title: string | null }[];
  /** Text subtitle streams can become WebVTT; bitmap ones (PGS, VobSub) cannot. */
  subtitles: { index: number; codec: string; language: string; title: string | null; isText: boolean; isDefault: boolean; isForced: boolean }[];
}

const TEXT_SUBTITLE_CODECS = new Set(['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text']);

/** Everything the upload pipeline needs to know about a source file. Throws if it is not a playable video. */
export async function probeDetailed(file: string): Promise<DetailedProbe> {
  let raw: string;
  try {
    raw = await run(FFPROBE, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]);
  } catch (e) {
    throw new Error(`Not a readable video file (${(e as Error).message.split('\n').filter(Boolean).pop() ?? 'ffprobe failed'})`);
  }
  const json = JSON.parse(raw) as {
    streams: {
      index: number;
      codec_type: string;
      codec_name?: string;
      pix_fmt?: string;
      profile?: string;
      width?: number;
      height?: number;
      channels?: number;
      avg_frame_rate?: string;
      disposition?: { default?: number; forced?: number; attached_pic?: number };
      tags?: { language?: string; title?: string };
    }[];
    format: { duration?: string; format_name?: string; bit_rate?: string; size?: string };
  };
  const video = json.streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  if (!video) throw new Error('The file has no video stream');
  const duration = Number(json.format.duration ?? 0);
  if (!(duration > 0)) throw new Error('The video has no duration (damaged or incomplete file)');
  if (!video.width || !video.height) throw new Error('The video stream has no picture size');
  const [num, den] = (video.avg_frame_rate ?? '0/1').split('/').map(Number);
  const audio = json.streams.filter((s) => s.codec_type === 'audio');
  const subs = json.streams.filter((s) => s.codec_type === 'subtitle');
  return {
    durationSeconds: Math.round(duration),
    width: video.width,
    height: video.height,
    audioLanguages: audio.map((s) => toIso1(s.tags?.language)),
    container: json.format.format_name ?? 'unknown',
    bitrate: Number(json.format.bit_rate) || null,
    sizeBytes: Number(json.format.size) || null,
    videoCodec: video.codec_name ?? 'unknown',
    pixFmt: video.pix_fmt ?? 'unknown',
    profile: video.profile ?? '',
    bitrateKbps: Math.round((Number(json.format.bit_rate) || 0) / 1000),
    frameRate: num && den ? Math.round((num / den) * 100) / 100 : null,
    audio: audio.map((s, i) => ({ index: i, codec: s.codec_name ?? 'unknown', language: toIso1(s.tags?.language), channels: s.channels ?? null, title: s.tags?.title ?? null })),
    subtitles: subs.map((s, i) => ({
      index: i,
      codec: s.codec_name ?? 'unknown',
      language: toIso1(s.tags?.language),
      title: s.tags?.title ?? null,
      isText: TEXT_SUBTITLE_CODECS.has(s.codec_name ?? ''),
      isDefault: !!s.disposition?.default,
      isForced: !!s.disposition?.forced,
    })),
  };
}

/** A JPEG frame from `atSeconds` into the video, at most 640 px wide. */
export async function extractThumbnail(input: string, outFile: string, atSeconds: number) {
  await mkdir(path.dirname(outFile), { recursive: true });
  await run(FFMPEG, ['-y', '-v', 'error', '-ss', String(Math.max(0, atSeconds)), '-i', input, '-frames:v', '1', '-vf', "scale='min(640,iw)':-2", '-q:v', '3', outFile]);
}

/** Converts the n-th subtitle stream of a video (or a whole .srt/.ass/.vtt file when streamIndex is null) to WebVTT. */
export async function convertSubtitleToVtt(input: string, outFile: string, streamIndex: number | null) {
  await mkdir(path.dirname(outFile), { recursive: true });
  const map = streamIndex == null ? [] : ['-map', `0:s:${streamIndex}`];
  await run(FFMPEG, ['-y', '-v', 'error', '-i', input, ...map, '-f', 'webvtt', outFile]);
}
