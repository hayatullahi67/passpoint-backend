import { Router } from 'express';
import { z } from 'zod';
import { authOf, authenticate, requireRole, scopeOf } from '../../middleware/authenticate.js';
import { biometricLimiter, gateLimiter } from '../../middleware/rateLimiters.js';
import { idParam, parse } from '../../middleware/validate.js';
import { requestContext } from '../../lib/audit.js';
import * as biometric from './biometric.service.js';

export const biometricRouter = Router();
biometricRouter.use(authenticate);

const parentOrStaff = requireRole('parent', 'school_admin', 'teacher', 'school_security');
const staff = requireRole('school_admin', 'teacher', 'school_security');
const gateStaff = requireRole('school_security');
const embedding = z.array(z.number()).length(128);

biometricRouter.get('/gate/settings', requireRole('school_admin', 'teacher', 'parent', 'school_security'), async (req, res) => {
  res.json(await biometric.gateSettings(scopeOf(req)));
});

biometricRouter.get('/biometrics/notice', parentOrStaff, (_req, res) => {
  res.json(biometric.biometricNotice());
});

biometricRouter.get('/students/:studentId/biometric-consent', parentOrStaff, async (req, res) => {
  res.json(await biometric.studentConsent(scopeOf(req), idParam(req.params['studentId'], 'student')));
});

biometricRouter.post('/students/:studentId/biometric-consent', requireRole('parent'), async (req, res) => {
  const { decision } = parse(z.strictObject({ decision: z.enum(['granted', 'declined', 'withdrawn']) }), req.body);
  res.json(await biometric.recordStudentConsent(authOf(req), scopeOf(req), idParam(req.params['studentId'], 'student'), decision, requestContext(req)));
});

biometricRouter.get('/students/:studentId/biometrics', parentOrStaff, async (req, res) => {
  res.json(await biometric.studentConsent(scopeOf(req), idParam(req.params['studentId'], 'student')));
});

biometricRouter.post('/students/:studentId/biometrics/face', biometricLimiter, staff, async (req, res) => {
  const { embedding: values, quality } = parse(z.strictObject({ embedding, quality: z.number().finite().min(0).max(1).optional() }), req.body);
  res.status(201).json(await biometric.enrolStudentFace(authOf(req), scopeOf(req), idParam(req.params['studentId'], 'student'), values, quality, requestContext(req)));
});

biometricRouter.delete('/students/:studentId/biometrics/face', staff, async (req, res) => {
  await biometric.removeStudentFace(authOf(req), scopeOf(req), idParam(req.params['studentId'], 'student'), requestContext(req));
  res.status(204).end();
});

biometricRouter.post('/pickup-passes/:passId/collector-face', biometricLimiter, staff, async (req, res) => {
  const { embedding: values, quality, collectorConfirmed } = parse(z.strictObject({ embedding, quality: z.number().finite().min(0).max(1).optional(), collectorConfirmed: z.literal(true) }), req.body);
  res.status(201).json(await biometric.enrolCollectorFace(authOf(req), scopeOf(req), idParam(req.params['passId'], 'pickup pass'), values, quality, requestContext(req), collectorConfirmed));
});

biometricRouter.post('/gate/identify-face', gateLimiter, biometricLimiter, gateStaff, async (req, res) => {
  const { embedding: values } = parse(z.strictObject({ embedding }), req.body);
  res.json(await biometric.identifyFace(authOf(req), scopeOf(req), values));
});
