import nodemailer, { type Transporter } from 'nodemailer';
import { env } from '../../config/env';

// Outgoing email. With SMTP settings in .env, mail goes out through your
// mailbox (Gmail, Outlook, Zoho, your domain's host…); without them it is
// printed to the console so development still works.

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
  /** Machine-readable kind, handy for tests and logs. */
  kind: 'VERIFY_EMAIL' | 'PASSWORD_RESET' | 'PASSWORD_CHANGED' | 'SECURITY_ALERT' | 'ADMIN_LOGIN' | 'SHOP_APPROVED' | 'SHOP_REJECTED' | 'SHOP_SUSPENDED' | 'SHOP_ORDER' | 'CREATOR_APPROVED' | 'CREATOR_REJECTED' | 'CREATOR_SUSPENDED' | 'TITLE_APPROVED' | 'TITLE_REJECTED' | 'TITLE_REMOVED' | 'TEST';
  /** Link the email asks the person to open. */
  link?: string;
  /** One-time code in the email, if any. */
  code?: string;
}

export interface Mailer {
  send(message: EmailMessage): Promise<void>;
}

/** Development: prints emails to the console. */
export class ConsoleMailer implements Mailer {
  async send(m: EmailMessage) {
    console.info(`[mail] to=${m.to} kind=${m.kind} subject="${m.subject}"${m.code ? ` code=${m.code}` : ''}${m.link ? ` link=${m.link}` : ''}`);
  }
}

/** Tests: keeps emails in memory. */
export class MemoryMailer implements Mailer {
  readonly sent: EmailMessage[] = [];
  async send(m: EmailMessage) {
    this.sent.push(m);
  }
  last(kind?: EmailMessage['kind']) {
    return [...this.sent].reverse().find((x) => !kind || x.kind === kind);
  }
}

/** Real email over SMTP. */
export class SmtpMailer implements Mailer {
  private readonly transport: Transporter;

  constructor(private readonly from = env.mailFrom) {
    this.transport = nodemailer.createTransport({
      host: env.smtp.host,
      port: env.smtp.port,
      secure: env.smtp.secure,
      auth: env.smtp.user ? { user: env.smtp.user, pass: env.smtp.pass } : undefined,
      pool: true,
      maxConnections: 3,
      connectionTimeout: 15_000,
    });
  }

  /** Logs in to the SMTP server without sending anything. Throws with the server's reason. */
  verify() {
    return this.transport.verify();
  }

  async send(m: EmailMessage) {
    await this.transport.sendMail({ from: this.from, to: m.to, subject: m.subject, text: m.text, html: m.html });
  }
}

/** SMTP when configured, otherwise the console. */
export function createMailer(): Mailer {
  return env.smtp.host ? new SmtpMailer() : new ConsoleMailer();
}
