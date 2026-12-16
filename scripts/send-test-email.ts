// Sends one test email with your SMTP settings from .env:
//   bun run mail:test you@example.com
import { env } from '../config/env';
import { SmtpMailer } from '../infrastructure/email/mailer';
import { renderEmail } from '../infrastructure/email/templates';

const to = process.argv[2];
if (!to) {
  console.error('Usage: bun run mail:test <your email address>');
  process.exit(1);
}
if (!env.smtp.host) {
  console.error('SMTP_HOST is empty. Fill in the SMTP_* lines in .env first (see .env.example).');
  process.exit(1);
}

const mailer = new SmtpMailer();
try {
  await mailer.verify();
  console.info(`Logged in to ${env.smtp.host}:${env.smtp.port} as ${env.smtp.user}`);
  const mail = renderEmail('TEST', process.argv[3] ?? 'ar', { code: '12345' });
  await mailer.send({ to, kind: 'TEST', ...mail, code: '12345' });
  console.info(`Sent a test email to ${to} from ${env.mailFrom}. Check the inbox (and spam).`);
  process.exit(0);
} catch (e) {
  console.error(`Sending failed: ${(e as Error).message}`);
  process.exit(1);
}
