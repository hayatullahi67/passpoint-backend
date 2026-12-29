import { randomUUID } from 'node:crypto';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { env } from './config/env.js';
import { logger } from './lib/logger.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { accountLimiter, globalLimiter, loginLimiter, registerLimiter, uploadLimiter } from './middleware/rateLimiters.js';
import { receivePhoto } from './lib/uploads.js';
import { adminRouter } from './modules/admin/admin.routes.js';
import { authenticate } from './middleware/authenticate.js';
import {
  authRouter,
  changeEmailHandler,
  changePasswordHandler,
  confirmEmailChangeHandler,
  deleteProfilePhotoHandler,
  forgotPasswordHandler,
  loginHandler,
  noStore,
  profileHandler,
  registerHandler,
  resendVerificationHandler,
  resetPasswordHandler,
  updateProfileHandler,
  uploadProfilePhotoHandler,
  userPhotoHandler,
  verifyEmailHandler,
} from './modules/auth/auth.routes.js';
import { estateRouter } from './modules/estates/estate.routes.js';
import { estateAdminRouter } from './modules/estates/estateAdmin.routes.js';
import { eventRouter } from './modules/events/event.routes.js';
import { eventOrganizerRouter } from './modules/events/eventOrganizer.routes.js';
import { membershipsRouter } from './modules/memberships/memberships.routes.js';
import { notificationsRouter } from './modules/notifications/notifications.routes.js';
import { estatesRouter, eventsRouter, metaRouter, schoolsRouter } from './modules/organizations/organizations.routes.js';
import { schoolRouter } from './modules/schools/school.routes.js';
import { schoolAdminRouter } from './modules/schools/schoolAdmin.routes.js';
import { biometricRouter } from './modules/schools/biometric.routes.js';

export function createApp() {
  const app = express();

  app.disable('x-powered-by');
  // Every reply is live data, so clients must never reuse a saved copy.
  app.set('etag', false);
  app.use('/api', noStore);
  // Needed for correct client IPs (rate limits, audit log) behind a proxy.
  // Vercel itself is always one proxy, so it is counted even if the setting was forgotten.
  app.set('trust proxy', process.env['VERCEL'] ? Math.max(env.TRUST_PROXY, 1) : env.TRUST_PROXY);

  app.use(
    pinoHttp({
      logger,
      genReqId: () => randomUUID(),
      customLogLevel: (_req, res, error) => (error || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info'),
      // Request bodies are never logged; only method, path and outcome.
      serializers: {
        req: (req) => ({ id: req.id, method: req.method, url: req.url }),
        res: (res) => ({ statusCode: res.statusCode }),
      },
    }),
  );

  app.use(helmet());

  // Mobile apps send no Origin header and are unaffected by CORS. Browsers are
  // only allowed from the origins listed in CORS_ORIGINS.
  const allowedOrigins = env.CORS_ORIGINS.split(',').map((origin) => origin.trim()).filter(Boolean);
  app.use(cors({ origin: allowedOrigins.length > 0 ? allowedOrigins : false }));

  app.use(globalLimiter);
  // Auth payloads are tiny; a small cap blunts oversized-body attacks.
  app.use(express.json({ limit: '20kb' }));

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  // Sign-up and sign-in
  app.post('/api/auth/register', noStore, registerLimiter, registerHandler);
  app.post('/api/auth/login', noStore, loginLimiter, loginHandler);

  // Email codes: confirm the address at sign-up, and reset a forgotten password
  app.post('/api/auth/verify-email', noStore, accountLimiter, authenticate, verifyEmailHandler);
  app.post('/api/auth/verify-email/resend', noStore, accountLimiter, authenticate, resendVerificationHandler);
  app.post('/api/auth/forgot-password', noStore, accountLimiter, forgotPasswordHandler);
  app.post('/api/auth/reset-password', noStore, accountLimiter, resetPasswordHandler);

  // The signed-in user's profile
  app.get('/api/profile', noStore, authenticate, profileHandler);
  app.patch('/api/profile', noStore, authenticate, updateProfileHandler); // name, phone + role details
  app.post('/api/profile/change-password', noStore, accountLimiter, authenticate, changePasswordHandler);
  app.post('/api/profile/change-email', noStore, accountLimiter, authenticate, changeEmailHandler);
  app.post('/api/profile/change-email/confirm', noStore, accountLimiter, authenticate, confirmEmailChangeHandler);

  // Profile pictures
  app.post('/api/profile/photo', noStore, uploadLimiter, authenticate, receivePhoto, uploadProfilePhotoHandler);
  app.delete('/api/profile/photo', noStore, authenticate, deleteProfilePhotoHandler);
  app.get('/api/users/:userId/photo', authenticate, userPhotoHandler);

  // Lists the sign-up form picks from (no account needed)
  app.use('/api/meta', metaRouter);
  app.use('/api/estates', estatesRouter); // estates -> streets -> houses
  app.use('/api/schools', schoolsRouter); // schools -> classes
  app.use('/api/events', eventsRouter);

  // Signed-in routes
  app.use('/api/auth', authRouter); // refresh, logout, choose account
  app.use('/api/memberships', membershipsRouter); // add an account, approve members
  app.use('/api/notifications', notificationsRouter); // the in-app list, and phones to push to
  app.use('/api/estate', estateRouter); // visitor codes, gate, gate log, dashboard, notices
  app.use('/api/estate-admin', estateAdminRouter); // streets and houses, members, create user, notices
  app.use('/api/school', schoolRouter); // students, attendance, pickup passes, school gate, alerts
  app.use('/api/school-admin', schoolAdminRouter); // classes, members, create user, student approvals
  app.use('/api/school', biometricRouter); // consent, encrypted face enrolment and face identification
  app.use('/api/event', eventRouter); // events, guest lists, the door
  app.use('/api/event-organizer', eventOrganizerRouter); // the organiser's security team
  app.use('/api/admin', adminRouter); // super admin

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

// Vercel runs the app exported here. On a computer, src/server.ts starts it instead.
export default createApp();
