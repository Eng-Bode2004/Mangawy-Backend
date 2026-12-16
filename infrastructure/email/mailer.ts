// Outgoing email. Swap ConsoleMailer for a real provider (SES, Resend,
// SMTP…) by implementing Mailer.

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  /** Machine-readable kind, handy for tests and templates. */
  kind: 'VERIFY_EMAIL' | 'PASSWORD_RESET' | 'PASSWORD_CHANGED' | 'SECURITY_ALERT';
  /** Link the email asks the person to open. */
  link?: string;
}

export interface Mailer {
  send(message: EmailMessage): Promise<void>;
}

/** Development: prints emails to the console. */
export class ConsoleMailer implements Mailer {
  async send(m: EmailMessage) {
    console.info(`[mail] to=${m.to} kind=${m.kind} subject="${m.subject}"${m.link ? ` link=${m.link}` : ''}`);
  }
}

/** Tests: keeps emails in memory. */
export class MemoryMailer implements Mailer {
  readonly sent: EmailMessage[] = [];
  async send(m: EmailMessage) {
    this.sent.push(m);
  }
  last(kind?: EmailMessage['kind']) {
    return [...this.sent].reverse().find((m) => !kind || m.kind === kind);
  }
}
