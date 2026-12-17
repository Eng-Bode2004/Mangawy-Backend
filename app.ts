import mongoose from 'mongoose';
import { env } from './config/env';
import { connectMongo } from './infrastructure/database/mongo';
import { createMailer, SmtpMailer } from './infrastructure/email/mailer';
import { initIdentity, JwksOAuthVerifier } from './Modules/Identity_Services';
import { initStreaming, startBackgroundJobs } from './Modules/streaming';
import { createApp, type StartupStatus } from './server';

process.on('unhandledRejection', (e) => console.error('[start] unhandled rejection:', e));

// The port opens first and the process never exits on a start-up failure.
// /health answers at once: 200 while starting or ready, 503 with the failed
// step while a step fails. Every other route answers 503 STARTING until ready.
// A failed start is retried, so a crash-and-restart loop never keeps the port
// closed (the platform's health check would only say "connection refused").
const status: StartupStatus = { state: 'starting' };
const mailer = createMailer();
const app = createApp({ mailer, oauth: new JwksOAuthVerifier() }, { status: () => status });
app.listen(env.port, () => console.info(`[start] listening on port ${env.port} (trust proxy: ${JSON.stringify(env.trustProxy)})`));

/** One line, no credentials or duplicate-key values: /health is public. */
const publicReason = (e: unknown) =>
  ((e as Error)?.message ?? String(e))
    .split('\n')[0]!
    .replace(/\/\/[^/@\s]+@/g, '//***@')
    .replace(/dup key: \{.*\}/, 'dup key: {…}')
    .slice(0, 300);

async function start() {
  const begun = Date.now();
  let step = '';
  const run = async <T,>(name: string, fn: () => Promise<T>) => {
    step = name;
    console.info(`[start] ${name}`);
    return fn();
  };
  try {
    if (mongoose.connection.readyState !== 1) await run('connecting to MongoDB', () => connectMongo(env.mongoUri));
    await run('identity: indexes and roles', () => initIdentity({ bootstrapAdminEmail: process.env.BOOTSTRAP_ADMIN_EMAIL }));
    const warnings = await run('streaming: indexes, storage, providers', initStreaming);
    Object.assign(status, { state: 'ready', step: undefined, error: undefined, warnings });
  } catch (e) {
    Object.assign(status, { state: 'failed', step, error: publicReason(e) });
    console.error(`[start] FAILED at "${step}":`, e);
    return false;
  }
  const took = ((Date.now() - begun) / 1000).toFixed(1);
  const warned = status.warnings?.length ? `, ${status.warnings.length} warning(s) above` : '';
  console.info(`Mangawy API ready on http://localhost:${env.port}/api/v1 (start-up took ${took}s${warned})`);
  return true;
}

// Retries after 10s, 20s, 40s… up to 5 minutes between attempts.
for (let attempt = 1, wait = 10; !(await start()); attempt++, wait = Math.min(wait * 2, 300)) {
  console.info(`[start] attempt ${attempt} failed; trying again in ${wait}s`);
  await new Promise((r) => setTimeout(r, wait * 1000));
}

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
