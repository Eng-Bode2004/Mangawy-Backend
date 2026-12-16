// Turns a source video into streamable packages with ffmpeg:
// HLS (fMP4 segments, several qualities, one audio rendition per language),
// DASH (same ladder) and a progressive MP4. Needs ffmpeg + ffprobe on PATH
// (or FFMPEG_PATH / FFPROBE_PATH). Runs where media is ingested, not per request.
import { mkdir, rm } from 'node:fs/promises';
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
    streams: { codec_type: string; width?: number; height?: number; tags?: { language?: string } }[];
    format: { duration?: string };
  };
  const video = json.streams.find((s) => s.codec_type === 'video');
  if (!video) throw new Error('The file has no video stream');
  return {
    durationSeconds: Math.round(Number(json.format.duration ?? 0)),
    width: video.width ?? 0,
    height: video.height ?? 0,
    audioLanguages: json.streams.filter((s) => s.codec_type === 'audio').map((s) => toIso1(s.tags?.language)),
  };
}

function ladderFor(sourceHeight: number, ladder: Rung[]) {
  const usable = ladder.filter((r) => r.height <= sourceHeight);
  return usable.length ? usable : [ladder[0]!];
}

function videoArgs(rungs: Rung[]) {
  const split = rungs.length > 1 ? `[0:v]split=${rungs.length}${rungs.map((_, i) => `[s${i}]`).join('')};` : '[0:v]null[s0];';
  const scales = rungs.map((r, i) => `[s${i}]scale=-2:${r.height}[v${i}]`).join(';');
  const args = ['-filter_complex', split + scales];
  rungs.forEach((_, i) => args.push('-map', `[v${i}]`));
  args.push('-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'main', '-pix_fmt', 'yuv420p', '-g', '48', '-keyint_min', '48', '-sc_threshold', '0');
  rungs.forEach((r, i) => args.push(`-b:v:${i}`, `${r.videoKbps}k`, `-maxrate:v:${i}`, `${Math.round(r.videoKbps * 1.07)}k`, `-bufsize:v:${i}`, `${r.videoKbps * 1.5}k`));
  return args;
}

/** HLS package: <outDir>/master.m3u8 + one folder per rendition. */
export async function packageHls(input: string, outDir: string, opts: { ladder?: Rung[]; audioLanguages: string[] }) {
  const info = await probe(input);
  const rungs = ladderFor(info.height, opts.ladder ?? DEFAULT_LADDER);
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  const audio = opts.audioLanguages.length ? opts.audioLanguages : info.audioLanguages;
  const args = ['-y', '-v', 'error', '-i', input, ...videoArgs(rungs)];
  audio.forEach((_, i) => args.push('-map', `0:a:${i}`));
  args.push('-c:a', 'aac', '-b:a', '128k', '-ac', '2');
  const map = [
    ...rungs.map((r, i) => `v:${i},agroup:aud,name:${r.height}p`),
    ...audio.map((lang, i) => `a:${i},agroup:aud,language:${lang},name:audio_${lang}_${i}${i === 0 ? ',default:yes' : ''}`),
  ].join(' ');
  args.push(
    '-f', 'hls', '-hls_time', '4', '-hls_playlist_type', 'vod', '-hls_segment_type', 'fmp4', '-hls_flags', 'independent_segments',
    '-hls_fmp4_init_filename', 'init.mp4', '-master_pl_name', 'master.m3u8', '-var_stream_map', map,
    '-hls_segment_filename', `${outDir.replaceAll('\\', '/')}/%v/seg_%03d.m4s`, `${outDir.replaceAll('\\', '/')}/%v/index.m3u8`,
  );
  await run(FFMPEG, args);
  return { manifest: path.join(outDir, 'master.m3u8'), info, rungs, audio };
}

/** DASH package: <outDir>/manifest.mpd, one adaptation set per audio language. */
export async function packageDash(input: string, outDir: string, opts: { ladder?: Rung[]; audioLanguages: string[] }) {
  const info = await probe(input);
  const rungs = ladderFor(info.height, opts.ladder ?? DEFAULT_LADDER);
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  const audio = opts.audioLanguages.length ? opts.audioLanguages : info.audioLanguages;
  const args = ['-y', '-v', 'error', '-i', input, ...videoArgs(rungs)];
  audio.forEach((_, i) => args.push('-map', `0:a:${i}`));
  args.push('-c:a', 'aac', '-b:a', '128k', '-ac', '2');
  audio.forEach((lang, i) => args.push(`-metadata:s:${rungs.length + i}`, `language=${toIso3(lang)}`));
  const sets = ['id=0,streams=v', ...audio.map((_, i) => `id=${i + 1},streams=${rungs.length + i}`)].join(' ');
  args.push('-f', 'dash', '-seg_duration', '4', '-use_template', '1', '-use_timeline', '1', '-adaptation_sets', sets, `${outDir.replaceAll('\\', '/')}/manifest.mpd`);
  await run(FFMPEG, args);
  return { manifest: path.join(outDir, 'manifest.mpd'), info, rungs, audio };
}

/** Progressive MP4 (first audio track), fast-start for streaming. */
export async function packageMp4(input: string, outFile: string, height = 720) {
  await mkdir(path.dirname(outFile), { recursive: true });
  await run(FFMPEG, ['-y', '-v', 'error', '-i', input, '-map', '0:v:0', '-map', '0:a:0?', '-vf', `scale=-2:'min(${height},ih)'`, '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', outFile]);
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
  args.push('-vf', `hue=h=${opts.hue ?? 0}`, '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k');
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
