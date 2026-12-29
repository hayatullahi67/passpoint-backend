import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),

  DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//, 'DATABASE_URL must be a postgresql:// connection string'),

  // Signs access tokens. Long and random; rotating it signs everyone out.
  JWT_ACCESS_SECRET: z.string().min(48, 'JWT_ACCESS_SECRET must be at least 48 characters'),
  JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(30),

  // Mixed into every password hash and kept out of the database.
  // Changing it invalidates every existing password.
  PASSWORD_PEPPER: z.string().min(32, 'PASSWORD_PEPPER must be at least 32 characters'),
  PASSWORD_MIN_LENGTH: z.coerce.number().int().min(8).max(64).default(8),

  // Signs QR codes so a made-up or edited QR is rejected at the gate.
  QR_SIGNING_SECRET: z.string().min(32, 'QR_SIGNING_SECRET must be at least 32 characters'),

  // School face biometrics. The switch stays off until the pilot is approved:
  // while it is off, enrolment is refused and the gate never matches a face.
  BIOMETRIC_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  // 32 random bytes, base64. Encrypts stored face templates with AES-256-GCM.
  // Optional: without it every biometric route fails closed (never falls back
  // to plain text). Generate with:
  //   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
  BIOMETRIC_ENCRYPTION_KEY: z
    .string()
    .optional()
    .refine((value) => {
      if (value === undefined || value === '') return true;
      const bytes = Buffer.from(value, 'base64');
      return bytes.length === 32 && bytes.toString('base64') === value;
    }, 'BIOMETRIC_ENCRYPTION_KEY must be 32 random bytes, base64-encoded'),

  // "console" prints emails instead of sending them; "smtp" and "emailjs" send for real.
  MAIL_MODE: z.enum(['console', 'smtp', 'emailjs']).default('console'),
  MAIL_FROM: z.string().min(3).default('Hentory <no-reply@hentory.local>'),
  SMTP_HOST: z.string().default(''),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_USER: z.string().default(''),
  SMTP_PASS: z.string().default(''),
  EMAILJS_SERVICE_ID: z.string().default(''),
  EMAILJS_TEMPLATE_ID: z.string().default(''),
  EMAILJS_PUBLIC_KEY: z.string().default(''),
  EMAILJS_PRIVATE_KEY: z.string().default(''),

  // Off only while no email provider is set up; on for real users.
  REQUIRE_EMAIL_VERIFICATION: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),

  // The Firebase key used to push notifications to phones. Without it, pushes are simply not sent.
  // On a computer it is read from the file; on the host, where there is no file, the whole
  // key is pasted into FIREBASE_SERVICE_ACCOUNT (as it is, or base64-encoded).
  FIREBASE_SERVICE_ACCOUNT_FILE: z.string().min(1).default('./firebase-service-account.json'),
  FIREBASE_SERVICE_ACCOUNT: z.string().optional(),

  LOGIN_MAX_FAILED_ATTEMPTS: z.coerce.number().int().min(3).max(20).default(5),
  LOGIN_LOCK_MINUTES: z.coerce.number().int().min(1).max(1440).default(15),

  // Comma-separated browser origins allowed to call the API. Mobile apps send no Origin.
  CORS_ORIGINS: z.string().default(''),
  // Number of reverse proxies in front of the API (0 when run directly).
  TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),

  // The time zone that decides what "today" is (attendance dates, dashboard numbers).
  // The host's own clock is GMT, which is an hour behind Nigeria.
  APP_TIMEZONE: z
    .string()
    .default('Africa/Lagos')
    .refine((zone) => {
      try {
        new Intl.DateTimeFormat('en', { timeZone: zone });
        return true;
      } catch {
        return false;
      }
    }, 'APP_TIMEZONE must be a time zone name such as Africa/Lagos'),

  SUPER_ADMIN_NAME: z.string().default('Platform Super Admin'),
  SUPER_ADMIN_EMAIL: z.string().optional(),
  SUPER_ADMIN_PASSWORD: z.string().optional(),
});

// On Vercel the API is always the live one, whatever NODE_ENV says there.
const parsed = envSchema.safeParse(process.env['VERCEL'] ? { ...process.env, NODE_ENV: 'production' } : process.env);

if (!parsed.success) {
  const problems = parsed.error.issues.map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`);
  // Refuse to start with a weak or missing secret rather than run insecurely.
  console.error(`Invalid environment configuration:\n${problems.join('\n')}`);
  process.exit(1);
}

export const env = parsed.data;

const mailProblems: string[] = [];
if (env.MAIL_MODE === 'smtp' && (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS)) {
  mailProblems.push('MAIL_MODE=smtp needs SMTP_HOST, SMTP_USER and SMTP_PASS.');
}
if (
  env.MAIL_MODE === 'emailjs' &&
  (!env.EMAILJS_SERVICE_ID || !env.EMAILJS_TEMPLATE_ID || !env.EMAILJS_PUBLIC_KEY || !env.EMAILJS_PRIVATE_KEY)
) {
  mailProblems.push('MAIL_MODE=emailjs needs EMAILJS_SERVICE_ID, EMAILJS_TEMPLATE_ID, EMAILJS_PUBLIC_KEY and EMAILJS_PRIVATE_KEY.');
}
// In production a printed email would put login codes in the server logs.
if (env.NODE_ENV === 'production' && env.MAIL_MODE === 'console') {
  mailProblems.push('Production must send real email: set MAIL_MODE=smtp or MAIL_MODE=emailjs.');
}
if (mailProblems.length > 0) {
  console.error(`Invalid email configuration:\n${mailProblems.map((problem) => `  - ${problem}`).join('\n')}`);
  process.exit(1);
}

export const isProduction = env.NODE_ENV === 'production';
export const isTest = env.NODE_ENV === 'test';
