import { env } from './config/env';
import { connectMongo } from './infrastructure/database/mongo';
import { createMailer, SmtpMailer } from './infrastructure/email/mailer';
import { initIdentity, JwksOAuthVerifier } from './Modules/Identity_Services';
import { initStreaming, startBackgroundJobs } from './Modules/streaming';
import { createApp } from './server';

// Each start-up step is logged, so a failed deploy's log shows where it stopped.
const step = (name: string) => console.info(`[start] ${name}`);
process.on('unhandledRejection', (e) => console.error('[start] unhandled rejection:', e));

step('connecting to MongoDB');
await connectMongo(env.mongoUri);
step('identity: indexes and roles');
await initIdentity({ bootstrapAdminEmail: process.env.BOOTSTRAP_ADMIN_EMAIL });
step('streaming: indexes, storage, providers');
await initStreaming();

step('mail');
const mailer = createMailer();
if (mailer instanceof SmtpMailer) {
  // Fail loudly at start-up rather than when the first person signs up.
  await mailer
    .verify()
    .then(() => console.info(`[mail] SMTP ready, sending as ${env.mailFrom}`))
    .catch((e: Error) => console.error(`[mail] SMTP login failed: ${e.message}`));
} else {
  console.info('[mail] SMTP_HOST not set: emails are printed here instead of sent');
}

const app = createApp({ mailer, oauth: new JwksOAuthVerifier() });
app.listen(env.port, () => {
  console.info(`Mangawy API on http://localhost:${env.port}/api/v1`);
  // Background work (AniList sync, video processing) starts once the API answers.
  startBackgroundJobs();
});
