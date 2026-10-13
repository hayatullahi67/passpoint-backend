import { env } from '../src/config/env.js';
import { sendWithEmailJs, toHtml, toText, type Mail } from '../src/lib/mailer.js';
import { writeFileSync } from 'node:fs';

/**
 * Sends one sample email so you can see what users will receive:
 *   npm run mail:test -- you@example.com
 * Without an address it only writes the design to mail-preview.html.
 */
const sample = (to: string): Mail => ({
  to,
  subject: '482913 is your PassPoint verification code',
  heading: 'Confirm your email address',
  greeting: 'Hello there,',
  intro: 'Welcome to PassPoint. Enter this code in the app to confirm your email address and finish setting up your account.',
  code: '482913',
  note: 'This code expires in 15 minutes and can be used once.\n\nThis is a sample message sent to check that email is set up correctly.',
});

async function main() {
  const to = process.argv[2];
  writeFileSync('mail-preview.html', toHtml(sample(to ?? 'you@example.com')));
  console.log('Design written to mail-preview.html (open it in a browser).');
  if (!to) return;

  if (env.MAIL_MODE !== 'emailjs') {
    console.log(`MAIL_MODE is "${env.MAIL_MODE}". Set MAIL_MODE=emailjs in .env to send through EmailJS.`);
    console.log(toText(sample(to)));
    return;
  }
  const problem = await sendWithEmailJs(sample(to));
  console.log(problem ?? `Sent to ${to}. Check the inbox (and the spam folder).`);
  if (problem) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
