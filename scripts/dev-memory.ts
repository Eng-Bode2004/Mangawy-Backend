// Runs the API on a throwaway in-memory MongoDB, for trying the dashboard
// or the apps locally. Emails (and their codes) are printed here, not sent.
//   bun run dev:memory          (add --demo for the test title, --sync for the scheduled AniList sync)
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../config/env';
import { connectMongo } from '../infrastructure/database/mongo';
import { ConsoleMailer } from '../infrastructure/email/mailer';
import { initIdentity, JwksOAuthVerifier } from '../Modules/Identity_Services';
import { initStreaming, startBackgroundJobs } from '../Modules/streaming';
import { createApp } from '../server';

const mongo = await MongoMemoryServer.create();
await connectMongo(mongo.getUri('mangawy_dev'));
await initIdentity();
await initStreaming();
if (process.env.DEMO === '1' || process.argv.includes('--demo')) {
  const { seedDemoTitle } = await import('../Modules/Media_Services/Services/demo');
  // Local machines send no CDN country header; pretend to be in Egypt unless told otherwise.
  if (!env.streaming.defaultCountry) (env.streaming as { defaultCountry: string | null }).defaultCountry = 'EG';
  console.info('[demo] packaging Mangawy Test Signal (ffmpeg)…');
  const demo = await seedDemoTitle({ episodes: 3, seconds: 40, premiumEpisodes: [3] });
  console.info(`[demo] ready: ${demo.anime.title} (${demo.anime._id}), ${demo.episodes.length} episodes`);
}
// Job worker for catalogue sync and uploads. The recurring AniList sync runs only with --sync.
startBackgroundJobs({ schedule: process.argv.includes('--sync') || process.env.SYNC_SCHEDULE === '1' });
const app = createApp({ mailer: new ConsoleMailer(), oauth: new JwksOAuthVerifier() });
app.listen(env.port, () => {
  console.info(`Mangawy API (in-memory database) on http://localhost:${env.port}/api/v1`);
  console.info(`Admin owner email(s): ${env.adminEmails.join(', ')}. Codes appear below as [mail] lines.`);
});
const stop = async () => {
  await mongo.stop();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
