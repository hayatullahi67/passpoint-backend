import nodemailer from 'nodemailer';
import { env, isProduction, isTest } from '../config/env.js';
import { inBackground } from './background.js';
import { logger } from './logger.js';

/** One email, described by its parts so it can be laid out properly. */
export interface Mail {
  to: string;
  subject: string;
  /** The line at the top of the message, e.g. "Confirm your email address". */
  heading: string;
  /** e.g. "Hello Sarah," */
  greeting: string;
  /** What the email says, before the code. */
  intro: string;
  /** A 6-digit code, shown large in its own box. */
  code?: string;
  /** Smaller print after the code: expiry, "ignore this if it was not you". */
  note?: string;
}

/** Emails "sent" while the automated tests run, newest last, with their plain-text form. */
export const testOutbox: (Mail & { text: string })[] = [];

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

const BRAND_RED = '#E51A24';
const INK = '#16171C';
const MUTED = '#6B7280';

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const paragraphs = (text: string, style: string) =>
  text
    .split(/\n{2,}/)
    .map((block) => `<p style="${style}">${escapeHtml(block).replace(/\n/g, '<br>')}</p>`)
    .join('');

/** The plain-text version, for mail apps that do not show HTML. */
export function toText(mail: Mail): string {
  return [mail.greeting, mail.intro, mail.code, mail.note, 'PassPoint\nSecure access for estates, schools and events']
    .filter((part): part is string => Boolean(part))
    .join('\n\n');
}

/**
 * The designed version, as a whole page. Email apps ignore most modern CSS,
 * so the layout uses tables, inline styles and old-fashioned attributes,
 * which Gmail, Outlook, Yahoo and Apple Mail all display the same way.
 */
export function toHtml(mail: Mail): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${escapeHtml(mail.subject)}</title>
</head>
<body style="margin:0;padding:0;background:${PAGE}">
${toHtmlBody(mail)}
</body>
</html>`;
}

const FONT = "font-family:'Segoe UI',Roboto,'Helvetica Neue',Helvetica,Arial,sans-serif";
const PAGE = '#F2F3F5';
const LINE = '#E6E8EC';

/**
 * The designed email without the page wrapper, for services such as EmailJS
 * that drop it into a template of their own.
 */
export function toHtmlBody(mail: Mail): string {
  const body = `${FONT};font-size:15px;line-height:24px;color:#3B3F47;margin:0 0 14px`;

  // The code sits in its own panel, large and evenly spaced, so it is easy
  // to read out or type. The left padding balances the gap after the last digit.
  const codePanel = mail.code
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:26px 0 22px">
        <tr>
          <td align="center" bgcolor="#FFF5F5" style="background:#FFF5F5;border:1px solid #F8D3D5;border-radius:14px;padding:22px 16px 20px">
            <div style="${FONT};font-size:11px;line-height:16px;font-weight:700;letter-spacing:2px;color:${BRAND_RED};text-transform:uppercase;margin:0 0 10px">Your verification code</div>
            <div style="font-family:'SFMono-Regular',Consolas,'Liberation Mono','Courier New',monospace;font-size:38px;line-height:44px;font-weight:700;letter-spacing:12px;padding-left:12px;color:${INK}">${escapeHtml(mail.code)}</div>
          </td>
        </tr>
      </table>`
    : '';

  const note = mail.note ? paragraphs(mail.note, `${FONT};font-size:13px;line-height:21px;color:${MUTED};margin:0 0 10px`) : '';

  // Shown by mail apps next to the subject, before the email is opened.
  const preview = mail.code ? `Your code is ${mail.code}. ${mail.heading}.` : mail.intro.split('\n')[0] ?? mail.heading;

  return `<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden">${escapeHtml(preview)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${PAGE}" style="background:${PAGE}">
  <tr>
    <td align="center" style="padding:36px 14px">
      <table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:560px">

        <tr>
          <td bgcolor="${INK}" style="background:${INK};border-radius:16px 16px 0 0;padding:26px 36px">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
              <tr>
                <td style="${FONT};font-size:23px;line-height:28px;font-weight:800;letter-spacing:0.2px;color:#FFFFFF">Pass<span style="color:${BRAND_RED}">Point</span></td>
                <td align="right" style="${FONT};font-size:11px;line-height:16px;font-weight:600;letter-spacing:1.4px;color:#9CA3AF;text-transform:uppercase">Secure access</td>
              </tr>
            </table>
          </td>
        </tr>
        <tr>
          <td bgcolor="${BRAND_RED}" height="4" style="background:${BRAND_RED};height:4px;font-size:0;line-height:0">&nbsp;</td>
        </tr>

        <tr>
          <td bgcolor="#FFFFFF" style="background:#FFFFFF;border-left:1px solid ${LINE};border-right:1px solid ${LINE};padding:38px 36px 26px">
            <h1 style="${FONT};font-size:24px;line-height:32px;font-weight:700;color:${INK};margin:0 0 20px">${escapeHtml(mail.heading)}</h1>
            <p style="${FONT};font-size:15px;line-height:24px;font-weight:600;color:${INK};margin:0 0 10px">${escapeHtml(mail.greeting)}</p>
            ${paragraphs(mail.intro, body)}
            ${codePanel}
            ${note}
          </td>
        </tr>

        <tr>
          <td bgcolor="#FFFFFF" style="background:#FFFFFF;border-left:1px solid ${LINE};border-right:1px solid ${LINE};padding:0 36px 34px">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
              <tr>
                <td bgcolor="#F7F8FA" style="background:#F7F8FA;border-left:3px solid ${INK};border-radius:0 10px 10px 0;padding:14px 18px;${FONT};font-size:13px;line-height:20px;color:#3B3F47">
                  <strong style="color:${INK}">Keep your account safe.</strong> PassPoint will never ask you for your password or a code by phone, chat or email. Do not share them with anyone.
                </td>
              </tr>
            </table>
          </td>
        </tr>

        <tr>
          <td bgcolor="#FAFBFC" style="background:#FAFBFC;border:1px solid ${LINE};border-radius:0 0 16px 16px;padding:22px 36px">
            <p style="${FONT};font-size:13px;line-height:20px;font-weight:700;color:${INK};margin:0 0 4px">PassPoint</p>
            <p style="${FONT};font-size:12px;line-height:19px;color:${MUTED};margin:0 0 10px">Secure access for estates, schools and events.</p>
            <p style="${FONT};font-size:11px;line-height:18px;color:#9CA3AF;margin:0">This is an automated message, so replies are not read. You received it because this address was used on PassPoint.<br>&copy; ${new Date().getFullYear()} PassPoint. All rights reserved.</p>
          </td>
        </tr>

      </table>
    </td>
  </tr>
</table>`;
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

const smtp =
  env.MAIL_MODE === 'smtp'
    ? nodemailer.createTransport({
        host: env.SMTP_HOST,
        port: env.SMTP_PORT,
        // Port 465 speaks TLS from the first byte; other ports upgrade with STARTTLS.
        secure: env.SMTP_PORT === 465,
        requireTLS: env.SMTP_PORT !== 465,
        auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
      })
    : null;

/** Shows an email in the server terminal. */
function printMail(mail: Mail, why: string): void {
  logger.info(`\n--- EMAIL (${why}) ---\nTo: ${mail.to}\nSubject: ${mail.subject}\n\n${toText(mail)}\n-------------------------------------------`);
}

const EMAILJS_URL ='https://api.emailjs.com/api/v1.0/email/send';
// EmailJS accepts one request a second; sends are queued a little further apart.
const EMAILJS_GAP_MS = 1100;
let emailJsQueue: Promise<void> = Promise.resolve();
let lastEmailJsAt = 0;

/** Sends through EmailJS. Returns the problem as text, or null when accepted. */
export async function sendWithEmailJs(mail: Mail): Promise<string | null> {
  const response = await fetch(EMAILJS_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(20_000),
    body: JSON.stringify({
      service_id: env.EMAILJS_SERVICE_ID,
      template_id: env.EMAILJS_TEMPLATE_ID,
      user_id: env.EMAILJS_PUBLIC_KEY,
      accessToken: env.EMAILJS_PRIVATE_KEY,
      template_params: {
        to_email: mail.to,
        subject: mail.subject,
        // The designed email, for a template whose content is {{{message_html}}}.
        message_html: toHtmlBody(mail),
        // The plain version, for a template that still uses {{message}}.
        message: toText(mail),
      },
    }),
  });
  if (response.ok) return null;
  return `EmailJS answered ${response.status}: ${(await response.text()).slice(0, 200)}`;
}

function queueEmailJs(mail: Mail): Promise<void> {
  const send = emailJsQueue.then(async () => {
    const wait = lastEmailJsAt + EMAILJS_GAP_MS - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    const problem = await sendWithEmailJs(mail);
    lastEmailJsAt = Date.now();
    if (problem) {
      logger.error({ to: mail.to, subject: mail.subject, problem }, 'Failed to send email');
      // While developing, show the email here so a sending problem does not block testing.
      if (!isProduction) printMail(mail, 'NOT SENT: EmailJS refused it, see the error above');
    }
  });
  // Keep the queue going even if one send throws.
  emailJsQueue = send.catch(() => undefined);
  return send;
}

/**
 * Sends one email. In development ("console" mode) it is printed in the
 * terminal instead, so everything can be tried without an email provider.
 * Never throws: a mail problem is logged, and must not break the request
 * that triggered it.
 */
async function deliverMail(mail: Mail): Promise<void> {
  try {
    if (isTest) {
      testOutbox.push({ ...mail, text: toText(mail) });
      return;
    }
    if (env.MAIL_MODE === 'emailjs') {
      await queueEmailJs(mail);
      return;
    }
    if (smtp) {
      await smtp.sendMail({ from: env.MAIL_FROM, to: mail.to, subject: mail.subject, text: toText(mail), html: toHtml(mail) });
      return;
    }
    printMail(mail, 'not sent: MAIL_MODE=console');
  } catch (error) {
    logger.error({ err: error, to: mail.to, subject: mail.subject }, 'Failed to send email');
  }
}

/** Sends one email (see above). Still delivered if the caller does not wait for it. */
export function sendMail(mail: Mail): Promise<void> {
  const work = deliverMail(mail);
  inBackground(work);
  return work;
}
