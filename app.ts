import { env } from './config/env';
import { connectMongo } from './infrastructure/database/mongo';
import { createMailer, SmtpMailer } from './infrastructure/email/mailer';
import { initIdentity, JwksOAuthVerifier } from './Modules/Identity_Services';
import { initStreaming, startBackgroundJobs } from './Modules/streaming';
import { createApp } from './server';

// Each start-up step is logged, so a failed deploy's log shows where it stopped.
const step = (name: string) => console.info(`[start] ${name}`);
process.on('unhandledRejection', (e) => console.error('[start] unhandled rejection:', e));

// The port opens first: /health answers at once and every other route answers
// 503 STARTING until the database work below is done. Index builds against a
// remote database can take longer than the platform's health-check window.
let ready = false;
const mailer = createMailer();
const app = createApp({ mailer, oauth: new JwksOAuthVerifier() }, { isReady: () => ready });
app.listen(env.port, () => console.info(`[start] listening on port ${env.port}`));

const started = Date.now();
try {
  step('connecting to MongoDB');
  await connectMongo(env.mongoUri);
  step('identity: indexes and roles');
  await initIdentity({ bootstrapAdminEmail: process.env.BOOTSTRAP_ADMIN_EMAIL });
  step('streaming: indexes, storage, providers');
  await initStreaming();
} catch (e) {
  console.error('[start] start-up failed:', e);
  process.exit(1);
}
ready = true;
console.info(`Mangawy API ready on http://localhost:${env.port}/api/v1 (start-up took ${((Date.now() - started) / 1000).toFixed(1)}s)`);
// Background work (AniList sync, video processing) starts once the API is ready.
startBackgroundJobs();

if (mailer instanceof SmtpMailer) {
  // Reported at start-up rather than when the first person signs up; does not block the API.
  mailer
    .verify()
    .then(() => console.info(`[mail] SMTP ready, sending as ${env.mailFrom}`))
    .catch((e: Error) => console.error(`[mail] SMTP login failed: ${e.message}`));
} else {
  console.info('[mail] SMTP_HOST not set: emails are printed here instead of sent');
}
