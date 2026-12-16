// Packages a video file Mangawy holds the rights to (HLS + DASH + MP4 with
// ffmpeg) into Mangawy storage, and attaches it — plus subtitles — to an
// episode. Uses the database in MONGODB_URI and the folder in MEDIA_ROOT.
//
//   bun run ingest -- --episode <episodeId> --provider <providerId> --file ./ep01.mkv \
//       [--protocols HLS,DASH,MP4] [--audio ja,ar] [--sub ar=./ep01.ar.srt --sub en=./ep01.en.vtt] [--default-sub ar]
//
// The provider must be a MANGAWY_STORAGE provider whose agreement covers the
// title; the episode still needs a license and an access rule before it plays.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { env } from '../config/env';
import { connectMongo, disconnectMongo } from '../infrastructure/database/mongo';
import { initIdentity } from '../Modules/Identity_Services';
import { initStreaming } from '../Modules/streaming';
import { ffmpegAvailable } from '../Modules/Media_Services/Services/packager';
import { ingestEpisodeVideo, ingestSubtitle } from '../Modules/Media_Services/Services/ingest';

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    episode: { type: 'string' },
    provider: { type: 'string' },
    file: { type: 'string' },
    protocols: { type: 'string', default: 'HLS,DASH,MP4' },
    audio: { type: 'string' },
    sub: { type: 'string', multiple: true, default: [] },
    'default-sub': { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});

const usage = () => {
  console.info('Usage: bun run ingest -- --episode <id> --provider <id> --file <video> [--protocols HLS,DASH,MP4] [--audio ja,ar] [--sub ar=file.srt] [--default-sub ar]');
  process.exit(1);
};
if (values.help || !values.episode || !values.provider || !values.file) usage();

const protocols = values.protocols!.split(',').map((p) => p.trim().toUpperCase());
if (!protocols.length || protocols.some((p) => !['HLS', 'DASH', 'MP4'].includes(p))) {
  console.error('--protocols takes HLS, DASH and/or MP4.');
  process.exit(1);
}
if (!(await ffmpegAvailable())) {
  console.error('ffmpeg and ffprobe are needed (install ffmpeg, or set FFMPEG_PATH / FFPROBE_PATH).');
  process.exit(1);
}

await connectMongo(env.mongoUri);
try {
  await initIdentity();
  await initStreaming();
  const started = Date.now();
  console.info(`Packaging ${path.basename(values.file!)} as ${protocols.join(', ')}…`);
  const results = await ingestEpisodeVideo({
    episodeId: values.episode!,
    providerId: values.provider!,
    sourceFile: path.resolve(values.file!),
    protocols: protocols as Array<'HLS' | 'DASH' | 'MP4'>,
    audioLanguages: values.audio ? values.audio.split(',').map((x) => x.trim().toLowerCase()) : undefined,
  });
  for (const r of results) console.info(`  ${r.protocol}: streaming asset ${r._id} (${r.qualities.map((q) => q.label).join(', ') || r.resolution || '—'}; audio ${r.audio_languages.join(', ') || '—'})`);

  for (const spec of values.sub ?? []) {
    const [lang, file] = spec.split('=');
    if (!lang || !file) {
      console.error(`Bad --sub "${spec}": use lang=path, e.g. ar=./ep01.ar.srt`);
      continue;
    }
    const sub = await ingestSubtitle({
      episodeId: values.episode!,
      content: await readFile(file, 'utf8'),
      filename: path.basename(file),
      languageCode: lang.toLowerCase(),
      isDefault: values['default-sub'] === lang,
      isOfficial: true,
    });
    console.info(`  subtitles ${lang}: ${sub._id}`);
  }
  console.info(`Done in ${Math.round((Date.now() - started) / 1000)} s.`);
} catch (e) {
  console.error(`Ingest failed: ${(e as Error).message}`);
  process.exitCode = 1;
} finally {
  await disconnectMongo();
}
