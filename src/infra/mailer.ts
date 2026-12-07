import { Injectable, Logger } from '@nestjs/common';
import nodemailer, { type Transporter } from 'nodemailer';
import { env } from '../config/env';

export interface Mail { to: string; subject: string; text: string; html?: string; channel?: 'alerts' }

const make = (url: string) => (url && env.NODE_ENV !== 'test' ? nodemailer.createTransport(url) : null);

/**
 * SMTP when SMTP_URL is set (Mailpit locally, Postmark/SES in prod); otherwise logs. Tests read `Mailer.outbox`.
 * `channel: 'alerts'` (bug alerts to the team) goes through ALERT_SMTP_URL instead, so the app's own emails are unaffected.
 */
@Injectable()
export class Mailer {
  static outbox: Mail[] = [];
  private readonly log = new Logger('Mailer');
  private readonly transport: Transporter | null = make(env.SMTP_URL);
  private readonly alerts: Transporter | null = make(env.ALERT_SMTP_URL);

  async send(m: Mail) {
    if (env.NODE_ENV === 'test') { Mailer.outbox.push(m); return; }
    const { channel, ...mail } = m;
    const t = channel === 'alerts' ? this.alerts : this.transport;
    if (!t) { this.log.log(`[mail → ${m.to}] ${m.subject}\n${m.text}`); return; }
    await t.sendMail({ from: (channel === 'alerts' && env.ALERT_MAIL_FROM) || env.MAIL_FROM, ...mail });
  }
}
