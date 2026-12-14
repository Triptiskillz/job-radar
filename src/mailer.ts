// SMTP sending for the auto-scan email (used only by src/auto.ts).
// SMTP settings come from .env in the project root (SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, MAIL_FROM).
// On Vercel / GitHub Actions they come from environment variables / secrets. The recipient is set on the dashboard.
import { loadEnv } from './db.ts';

export interface Mail { subject: string; html: string; text: string }

export function smtpConfigured(): boolean {
  loadEnv();
  return !!process.env.SMTP_HOST;
}

export async function sendMail(to: string, mail: Mail): Promise<string> {
  loadEnv();
  const { SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS, MAIL_FROM } = process.env;
  if (!SMTP_HOST) throw new Error('SMTP_HOST is not set (see .env)');
  if (!to) throw new Error('No recipient: set the email address on the dashboard');
  const port = Number(SMTP_PORT || 587);
  // loaded lazily so the scanner and dashboard keep working without `npm install`
  const nodemailer = (await import('nodemailer')).default;
  const transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port,
    secure: SMTP_SECURE ? SMTP_SECURE === 'true' : port === 465,
    auth: SMTP_USER ? { user: SMTP_USER, pass: (SMTP_PASS ?? '').replace(/\s+/g, '') } : undefined,
  });
  const info = await transporter.sendMail({
    // MAIL_FROM may be `Name <addr>` or a bare address; keep the address, label it Job Radar
    from: { name: 'Job Radar', address: /<([^>]+)>/.exec(MAIL_FROM ?? '')?.[1] ?? (MAIL_FROM || SMTP_USER || '') },
    to,
    subject: mail.subject,
    html: mail.html,
    text: mail.text,
  });
  return info.messageId;
}
