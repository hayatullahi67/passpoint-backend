import { Router } from 'express';
import { z } from 'zod';
import { audit, requestContext } from '../../lib/audit.js';
import { localDate } from '../../lib/codes.js';
import { forbidden, notFound } from '../../lib/errors.js';
import { notifyMembers } from '../../lib/notify.js';
import { prisma } from '../../lib/prisma.js';
import { authenticate, authOf, requireRole, scopeOf } from '../../middleware/authenticate.js';
import { gateLimiter, uploadLimiter } from '../../middleware/rateLimiters.js';
import { deletePhoto, receivePhoto, savePhoto, sendPhoto } from '../../lib/uploads.js';
import { idParam, parse } from '../../middleware/validate.js';
import { phoneSchema } from '../auth/auth.schemas.js';
import * as school from './school.service.js';
import { assertCodeGateEnabled, consumeFaceAuthorization } from './biometric.service.js';

/**
 * Day-to-day school work: students, attendance, pickup passes, the school
 * gate, the gate log, dashboard numbers and alerts. Every route needs a
 * signed-in school account, and the school always comes from the token.
 */
export const schoolRouter = Router();

schoolRouter.use(authenticate);

const anySchoolRole = requireRole('school_admin', 'teacher', 'parent', 'school_security');
const staff = requireRole('school_admin', 'teacher', 'school_security');
const canEnrol = requireRole('parent', 'school_admin');
const canMark = requireRole('teacher', 'school_admin');
const parentOnly = requireRole('parent');
const parentOrAdmin = requireRole('parent', 'school_admin');
const passViewers = requireRole('parent', 'school_admin', 'school_security');
const gateStaff = requireRole('school_security');

const page = z.coerce.number().int().min(1).max(1000).default(1);
const search = z.string().trim().min(1).max(100).optional();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-10-11.');
const RELEASE_MODES = ['authorized_pickup', 'self_release', 'school_bus'] as const;
const releaseMode = z.enum(RELEASE_MODES, 'Select how the student leaves school.');
const fullName = z.string('Student\'s full name is required.').trim().min(2, 'Student\'s full name is required.').max(120);
const optionalFullName = z.string().trim().max(120).optional();
const classId = z.number('Select the class.').int().positive('Select the class.');

// ---------------------------------------------------------------------------
// Students
// ---------------------------------------------------------------------------

const parentEnrolSchema = z.strictObject({ fullName: optionalFullName, classId, releaseMode: releaseMode.default('authorized_pickup') });
const adminEnrolSchema = parentEnrolSchema.extend({
  /** Optional: link the child to a parent already registered at the school. */
  parentMembershipId: z.number().int().positive().optional(),
});

/** POST /api/school/students : a parent enrols a child, or the admin adds a student. */
schoolRouter.post('/students', canEnrol, async (req, res) => {
  const scope = scopeOf(req);
  const input = parse(scope.role === 'school_admin' ? adminEnrolSchema : parentEnrolSchema, req.body);
  res.status(201).json(await school.enrolStudent(authOf(req), scope, input, requestContext(req)));
});

const listStudentsSchema = z.strictObject({
  status: z.enum(['pending', 'active', 'rejected', 'withdrawn']).optional(),
  classId: z.coerce.number().int().positive().optional(),
  search,
  page,
});

/** GET /api/school/students?status=&classId=&search=&page= : the students the caller may see. */
schoolRouter.get('/students', anySchoolRole, async (req, res) => {
  res.json(await school.listStudents(scopeOf(req), parse(listStudentsSchema, req.query)));
});

/** GET /api/school/students/:studentId */
schoolRouter.get('/students/:studentId', anySchoolRole, async (req, res) => {
  res.json(await school.getStudent(scopeOf(req), idParam(req.params['studentId'], 'student')));
});

const atLeastOne = (value: Record<string, unknown>) => Object.values(value).some((field) => field !== undefined);
// A parent may only change how their child leaves; the admin may also rename or move class.
const parentUpdateSchema = z.strictObject({ releaseMode });
const adminUpdateSchema = z
  .strictObject({ fullName: fullName.optional(), classId: classId.optional(), releaseMode: releaseMode.optional() })
  .refine(atLeastOne, 'Send at least one field to change.');

/** PATCH /api/school/students/:studentId */
schoolRouter.patch('/students/:studentId', parentOrAdmin, async (req, res) => {
  const scope = scopeOf(req);
  const studentId = idParam(req.params['studentId'], 'student');
  const input = parse(scope.role === 'school_admin' ? adminUpdateSchema : parentUpdateSchema, req.body);
  res.json(await school.updateStudent(authOf(req), scope, studentId, input, requestContext(req)));
});

/** POST /api/school/students/:studentId/photo : upload the child's photo (multipart field "photo"). */
schoolRouter.post('/students/:studentId/photo', uploadLimiter, parentOrAdmin, receivePhoto, async (req, res) => {
  const scope = scopeOf(req);
  const studentId = idParam(req.params['studentId'], 'student');
  // Checked before the picture is stored, so nothing is written for a child that is not theirs.
  await school.getStudent(scope, studentId);

  const fileName = await savePhoto(req);
  try {
    const { previous, student } = await school.setStudentPhoto(authOf(req), scope, studentId, fileName, requestContext(req));
    await deletePhoto(previous);
    res.status(201).json({ student });
  } catch (error) {
    await deletePhoto(fileName);
    throw error;
  }
});

/** GET /api/school/students/:studentId/photo : the picture itself, for anyone allowed to see the student. */
schoolRouter.get('/students/:studentId/photo', anySchoolRole, async (req, res) => {
  const studentId = idParam(req.params['studentId'], 'student');
  await sendPhoto(res, await school.studentPhotoFile(scopeOf(req), studentId));
});

/** DELETE /api/school/students/:studentId/photo */
schoolRouter.delete('/students/:studentId/photo', parentOrAdmin, async (req, res) => {
  const studentId = idParam(req.params['studentId'], 'student');
  const { previous, student } = await school.setStudentPhoto(authOf(req), scopeOf(req), studentId, null, requestContext(req));
  await deletePhoto(previous);
  res.json({ student });
});

const historySchema = z.strictObject({ from: day.optional(), to: day.optional() });

/** GET /api/school/students/:studentId/attendance?from=&to= : attendance history (default last 30 days). */
schoolRouter.get('/students/:studentId/attendance', requireRole('parent', 'teacher', 'school_admin'), async (req, res) => {
  const { from, to } = parse(historySchema, req.query);
  res.json(await school.getStudentAttendance(scopeOf(req), idParam(req.params['studentId'], 'student'), from, to));
});

// ---------------------------------------------------------------------------
// Attendance
// ---------------------------------------------------------------------------

const markSchema = z.strictObject({
  records: z
    .array(
      z.strictObject({
        studentId: z.number().int().positive(),
        status: z.enum(['present', 'late', 'absent'], 'Status must be present, late or absent.'),
      }),
    )
    .min(1, 'Send at least one student.')
    .max(300),
});

/** POST /api/school/attendance : mark today's attendance for one or many students. */
schoolRouter.post('/attendance', canMark, async (req, res) => {
  const { records } = parse(markSchema, req.body);
  res.json(await school.markAttendance(authOf(req), scopeOf(req), records, requestContext(req)));
});

const rosterSchema = z.strictObject({
  classId: z.coerce.number().int().positive().optional(),
  date: day.optional(),
});

/** GET /api/school/attendance?classId=&date= : a class list with each student's status for the day. */
schoolRouter.get('/attendance', canMark, async (req, res) => {
  const query = parse(rosterSchema, req.query);
  res.json(await school.getRoster(scopeOf(req), query.classId, query.date ?? localDate()));
});

// ---------------------------------------------------------------------------
// Pickup passes
// ---------------------------------------------------------------------------

const dateTime = (label: string) =>
  z.iso
    .datetime({ offset: true, error: `${label} must be a date and time, e.g. 2026-10-11T14:30:00Z.` })
    .transform((value) => new Date(value));

const pickupSchema = z.strictObject({
  studentId: z.number('Select the child.').int().positive('Select the child.'),
  collectorName: z.string('Collector name is required.').trim().min(2, 'Collector name is required.').max(120),
  collectorPhone: z.string('Collector phone number is required.').pipe(phoneSchema),
  relationship: z.enum(['uncle', 'aunt', 'driver', 'grandparent', 'sibling', 'other'], 'Select the relationship.'),
  notes: z.string().trim().max(500).optional(),
  validFrom: dateTime('Valid from'),
  validTo: dateTime('Valid until'),
});

/** POST /api/school/pickup-passes : a parent authorises someone to collect their child. */
schoolRouter.post('/pickup-passes', parentOnly, async (req, res) => {
  const input = parse(pickupSchema, req.body);
  res.status(201).json(await school.createPickupPass(authOf(req), scopeOf(req), input, requestContext(req)));
});

const listPickupSchema = z.strictObject({
  status: z.enum(['active', 'expired', 'used', 'revoked']).optional(),
  studentId: z.coerce.number().int().positive().optional(),
  page,
});

/** GET /api/school/pickup-passes?status=&studentId=&page= */
schoolRouter.get('/pickup-passes', passViewers, async (req, res) => {
  res.json(await school.listPickupPasses(scopeOf(req), parse(listPickupSchema, req.query)));
});

/** POST /api/school/pickup-passes/:passId/revoke */
schoolRouter.post('/pickup-passes/:passId/revoke', parentOrAdmin, async (req, res) => {
  const passId = idParam(req.params['passId'], 'pickup pass');
  res.json(await school.revokePickupPass(authOf(req), scopeOf(req), passId, requestContext(req)));
});

// ---------------------------------------------------------------------------
// School gate
// ---------------------------------------------------------------------------

const lookupSchema = z.strictObject({
  code: z.string('Enter or scan a code.').trim().min(1, 'Enter or scan a code.').max(200),
});
const gateMethod = z.enum(['code', 'face']).default('code');

/** POST /api/school/gate/lookup : step one, check a student card or pickup pass. */
schoolRouter.post('/gate/lookup', gateLimiter, gateStaff, async (req, res) => {
  const { code } = parse(lookupSchema, req.body);
  // A school that has turned code identification off cannot use codes at the gate.
  await assertCodeGateEnabled(scopeOf(req).organizationId);
  res.json(await school.lookupCode(authOf(req), scopeOf(req), code));
});

/** POST /api/school/gate/students/:studentId/check-in : the student arrives. */
schoolRouter.post('/gate/students/:studentId/check-in', gateLimiter, gateStaff, async (req, res) => {
  const studentId = idParam(req.params['studentId'], 'student');
  const { method, faceAuthorization } = parse(z.strictObject({ method: gateMethod, faceAuthorization: z.string().min(20).optional() }), req.body);
  if (method === 'face') await consumeFaceAuthorization(authOf(req), scopeOf(req), faceAuthorization ?? '', 'check_in', studentId);
  else await assertCodeGateEnabled(scopeOf(req).organizationId);
  res.json(await school.checkInStudent(authOf(req), scopeOf(req), studentId, requestContext(req), method));
});

/** POST /api/school/gate/students/:studentId/check-out : step out for a short while. */
schoolRouter.post('/gate/students/:studentId/check-out', gateLimiter, gateStaff, async (req, res) => {
  const studentId = idParam(req.params['studentId'], 'student');
  const { method, faceAuthorization } = parse(z.strictObject({ method: gateMethod, faceAuthorization: z.string().min(20).optional() }), req.body);
  if (method === 'face') await consumeFaceAuthorization(authOf(req), scopeOf(req), faceAuthorization ?? '', 'check_out', studentId);
  else await assertCodeGateEnabled(scopeOf(req).organizationId);
  res.json(await school.checkOutStudent(authOf(req), scopeOf(req), studentId, requestContext(req), method));
});

const releaseSchema = z.strictObject({
  /** Required unless the student may leave on their own or by school bus. */
  pickupPassId: z.number().int().positive().optional(),
  method: gateMethod,
  faceAuthorization: z.string().min(20).optional(),
});

/** POST /api/school/gate/students/:studentId/release : the student leaves. */
schoolRouter.post('/gate/students/:studentId/release', gateLimiter, gateStaff, async (req, res) => {
  const studentId = idParam(req.params['studentId'], 'student');
  const { pickupPassId, method, faceAuthorization } = parse(releaseSchema, req.body);
  if (method === 'face') await consumeFaceAuthorization(authOf(req), scopeOf(req), faceAuthorization ?? '', 'release', studentId, pickupPassId);
  else await assertCodeGateEnabled(scopeOf(req).organizationId);
  res.json(await school.releaseStudent(authOf(req), scopeOf(req), studentId, pickupPassId, requestContext(req), method));
});

const denySchema = z.strictObject({ reason: z.string().trim().min(1).max(100).optional(), method: gateMethod, faceAuthorization: z.string().min(20).optional() });

/** POST /api/school/gate/pickup-passes/:passId/deny : the officer turns the collector away. */
schoolRouter.post('/gate/pickup-passes/:passId/deny', gateLimiter, gateStaff, async (req, res) => {
  const passId = idParam(req.params['passId'], 'pickup pass');
  const { reason, method, faceAuthorization } = parse(denySchema, req.body);
  if (method === 'face') await consumeFaceAuthorization(authOf(req), scopeOf(req), faceAuthorization ?? '', 'deny', undefined, passId);
  else await assertCodeGateEnabled(scopeOf(req).organizationId);
  res.json(await school.denyPickup(authOf(req), scopeOf(req), passId, reason, method));
});

// ---------------------------------------------------------------------------
// Gate log, dashboard
// ---------------------------------------------------------------------------

const listLogsSchema = z.strictObject({
  action: z.enum(['arrival', 'release', 'check_out', 'check_in']).optional(),
  result: z.enum(['success', 'denied']).optional(),
  date: day.optional(),
  search,
  page,
});

/** GET /api/school/logs?action=&result=&date=&search=&page= */
schoolRouter.get('/logs', anySchoolRole, async (req, res) => {
  res.json(await school.listGateLogs(scopeOf(req), parse(listLogsSchema, req.query)));
});

/** GET /api/school/dashboard : the counters for the caller's role. */
schoolRouter.get('/dashboard', anySchoolRole, async (req, res) => {
  res.json(await school.getDashboard(scopeOf(req)));
});

// ---------------------------------------------------------------------------
// Alerts and notices
// ---------------------------------------------------------------------------

const NOTICE_CATEGORIES = ['safety_alert', 'school_bus_delay', 'weather_warning', 'general_info'] as const;

const noticeSchema = z.strictObject({
  category: z.enum(NOTICE_CATEGORIES, 'Select the alert category.').default('general_info'),
  title: z.string().trim().min(2).max(150).optional(),
  message: z.string('Message is required.').trim().min(2, 'Message is required.').max(2000),
});

const CATEGORY_TITLE: Record<(typeof NOTICE_CATEGORIES)[number], string> = {
  safety_alert: 'Safety Alert',
  school_bus_delay: 'School Bus Delay',
  weather_warning: 'Weather Warning',
  general_info: 'General Information',
};

/** POST /api/school/notices : the admin or a teacher sends an alert to the school. */
schoolRouter.post('/notices', canMark, async (req, res) => {
  const auth = authOf(req);
  const { organizationId } = scopeOf(req);
  const input = parse(noticeSchema, req.body);

  const notice = await prisma.notice.create({
    data: {
      organizationId,
      createdById: auth.userId,
      category: input.category,
      title: input.title ?? CATEGORY_TITLE[input.category],
      message: input.message,
    },
    select: { id: true, category: true, title: true, message: true, createdAt: true },
  });
  await notifyMembers(
    organizationId,
    [],
    { type: `alert.${input.category}`, title: notice.title, body: notice.message, data: { noticeId: notice.id } },
    { exceptUserId: auth.userId },
  );
  void audit('school.notice_posted', requestContext(req), { userId: auth.userId, metadata: { noticeId: notice.id, category: input.category } });
  res.status(201).json({ notice });
});

const listNoticesSchema = z.strictObject({ category: z.enum(NOTICE_CATEGORIES).optional(), page });

/** GET /api/school/notices?category=&page= : everyone at the school can read these. */
schoolRouter.get('/notices', anySchoolRole, async (req, res) => {
  const query = parse(listNoticesSchema, req.query);
  const where = { organizationId: scopeOf(req).organizationId, ...(query.category ? { category: query.category } : {}) };
  const [total, notices] = await Promise.all([
    prisma.notice.count({ where }),
    prisma.notice.findMany({
      where,
      orderBy: { id: 'desc' },
      skip: (query.page - 1) * school.PAGE_SIZE,
      take: school.PAGE_SIZE,
      select: { id: true, category: true, title: true, message: true, createdAt: true, createdBy: { select: { fullName: true } } },
    }),
  ]);
  res.json({
    notices: notices.map(({ createdBy, ...notice }) => ({ ...notice, postedBy: createdBy.fullName })),
    page: query.page,
    pageSize: school.PAGE_SIZE,
    total,
  });
});

/** DELETE /api/school/notices/:noticeId : the admin, or the teacher who posted it. */
schoolRouter.delete('/notices/:noticeId', staff, async (req, res) => {
  const auth = authOf(req);
  const scope = scopeOf(req);
  const noticeId = idParam(req.params['noticeId'], 'notice');

  const notice = await prisma.notice.findFirst({
    where: { id: noticeId, organizationId: scope.organizationId },
    select: { id: true, createdById: true },
  });
  if (!notice) throw notFound('NOTICE_NOT_FOUND', 'That notice was not found.');
  if (scope.role !== 'school_admin' && notice.createdById !== auth.userId) {
    throw forbidden('NOT_YOUR_NOTICE', 'You can only remove notices you posted.');
  }

  await prisma.notice.delete({ where: { id: noticeId } });
  res.status(204).end();
});
