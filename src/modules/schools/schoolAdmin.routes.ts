import { Router } from 'express';
import { z } from 'zod';
import { describeRole } from '../../config/organizationTypes.js';
import { audit, requestContext } from '../../lib/audit.js';
import { localDate } from '../../lib/codes.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { isUniqueViolation, prisma } from '../../lib/prisma.js';
import { matches } from '../../lib/search.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { authenticate, authOf, requireRole, scopeOf } from '../../middleware/authenticate.js';
import { idParam, parse } from '../../middleware/validate.js';
import { emailSchema, phoneSchema } from '../auth/auth.schemas.js';
import { hashPassword, PASSWORD_MAX_LENGTH, passwordWeakness } from '../auth/password.js';
import * as school from './school.service.js';
import * as biometric from './biometric.service.js';

/**
 * School admin: classes, staff and parents, student approvals, and creating
 * users. Every query is limited to the school in the verified token.
 */
export const schoolAdminRouter = Router();

schoolAdminRouter.use(authenticate, requireRole('school_admin'));

const className = z.string('Class name is required.').trim().min(1, 'Class name is required.').max(100);

// ---------------------------------------------------------------------------
// Classes
// ---------------------------------------------------------------------------

/** GET /api/school-admin/classes : every class with its teachers, student count and today's attendance. */
schoolAdminRouter.get('/classes', async (req, res) => {
  const { organizationId } = scopeOf(req);
  const date = localDate();
  const classes = await prisma.schoolClass.findMany({
    where: { organizationId },
    orderBy: { name: 'asc' },
    select: {
      id: true,
      name: true,
      teachers: {
        where: { status: 'active', role: 'teacher' },
        select: { id: true, user: { select: { id: true, fullName: true } } },
      },
      students: {
        where: { status: 'active' },
        select: { attendance: { where: { date }, select: { status: true } } },
      },
    },
  });

  res.json({
    classes: classes.map((item) => {
      const statuses = item.students.map((student) => student.attendance[0]?.status ?? 'not_marked');
      const count = (status: string) => statuses.filter((value) => value === status).length;
      return {
        id: item.id,
        name: item.name,
        teacherCount: item.teachers.length,
        teachers: item.teachers.map((teacher) => ({ membershipId: teacher.id, fullName: teacher.user.fullName })),
        studentCount: item.students.length,
        today: { present: count('present') + count('late'), absent: count('absent'), notMarked: count('not_marked') },
      };
    }),
  });
});

const classesSchema = z.strictObject({
  classes: z.array(className).min(1, 'Enter at least one class.').max(200),
});

/** POST /api/school-admin/classes : add one or many classes; ones that already exist are skipped. */
schoolAdminRouter.post('/classes', async (req, res) => {
  const { organizationId } = scopeOf(req);
  const names = [...new Set(parse(classesSchema, req.body).classes)];

  const { count } = await prisma.schoolClass.createMany({
    data: names.map((name) => ({ organizationId, name })),
    skipDuplicates: true,
  });
  const classes = await prisma.schoolClass.findMany({
    where: { organizationId },
    orderBy: { name: 'asc' },
    select: { id: true, name: true },
  });

  void audit('school.classes_added', requestContext(req), {
    userId: authOf(req).userId,
    metadata: { organizationId, added: count },
  });
  res.status(201).json({ added: count, skipped: names.length - count, classes });
});

/** PATCH /api/school-admin/classes/:classId : rename a class. */
schoolAdminRouter.patch('/classes/:classId', async (req, res) => {
  const { organizationId } = scopeOf(req);
  const classId = idParam(req.params['classId'], 'class');
  const { name } = parse(z.strictObject({ name: className }), req.body);

  try {
    const { count } = await prisma.schoolClass.updateMany({ where: { id: classId, organizationId }, data: { name } });
    if (count === 0) throw notFound('CLASS_NOT_FOUND', 'That class was not found in your school.');
  } catch (error) {
    if (isUniqueViolation(error)) throw conflict('CLASS_EXISTS', 'Your school already has a class with that name.');
    throw error;
  }
  res.json({ class: { id: classId, name } });
});

/** DELETE /api/school-admin/classes/:classId : only when no teacher or student is in the class. */
schoolAdminRouter.delete('/classes/:classId', async (req, res) => {
  const { organizationId } = scopeOf(req);
  const classId = idParam(req.params['classId'], 'class');

  const schoolClass = await prisma.schoolClass.findFirst({
    where: { id: classId, organizationId },
    select: { id: true, _count: { select: { teachers: true, students: true } } },
  });
  if (!schoolClass) throw notFound('CLASS_NOT_FOUND', 'That class was not found in your school.');
  if (schoolClass._count.teachers > 0) {
    throw conflict('CLASS_IN_USE', 'Teachers are registered to this class, so it cannot be removed.');
  }
  if (schoolClass._count.students > 0) {
    throw conflict('CLASS_IN_USE', 'Students are enrolled in this class, so it cannot be removed.');
  }

  await prisma.schoolClass.delete({ where: { id: classId } });
  res.status(204).end();
});

// ---------------------------------------------------------------------------
// Students: approve the children parents enrol
// ---------------------------------------------------------------------------

const studentStatusSchema = z.strictObject({
  status: z.enum(['active', 'rejected', 'withdrawn'], 'Status must be active, rejected or withdrawn.'),
});

/** PATCH /api/school-admin/students/:studentId/status : approve, reject or withdraw a student. */
schoolAdminRouter.patch('/students/:studentId/status', async (req, res) => {
  const studentId = idParam(req.params['studentId'], 'student');
  const { status } = parse(studentStatusSchema, req.body);
  res.json(await school.reviewStudent(authOf(req), scopeOf(req), studentId, status, requestContext(req)));
});

// ---------------------------------------------------------------------------
// Members: teachers, parents and security
// ---------------------------------------------------------------------------

const STAFF_ROLES = ['teacher', 'parent', 'school_security'] as const;

const memberSelect = {
  id: true,
  role: true,
  status: true,
  assignedGate: true,
  shift: true,
  canEnrolBiometrics: true,
  createdAt: true,
  user: { select: { id: true, fullName: true, email: true, phone: true, lastLoginAt: true } },
  schoolClass: { select: { id: true, name: true } },
  _count: { select: { children: { where: { status: { in: ['pending', 'active'] } } } } },
} satisfies Prisma.MembershipSelect;

type MemberRow = Awaited<ReturnType<typeof findMember>>;

function findMember(membershipId: number) {
  return prisma.membership.findUniqueOrThrow({ where: { id: membershipId }, select: memberSelect });
}

function memberView({ _count, schoolClass, ...member }: MemberRow) {
  return {
    ...member,
    roleLabel: describeRole('school', member.role),
    class: schoolClass,
    /** Parents only: how many children they have enrolled. */
    childrenCount: _count.children,
  };
}

const membersQuerySchema = z.strictObject({
  role: z.enum(STAFF_ROLES).optional(),
  status: z.enum(['pending', 'active', 'rejected', 'suspended']).optional(),
  classId: z.coerce.number().int().positive().optional(),
  search: z.string().trim().min(1).max(100).optional(),
  page: z.coerce.number().int().min(1).max(1000).default(1),
});

/** GET /api/school-admin/members?role=&status=&classId=&search=&page= : staff directory and parents. */
schoolAdminRouter.get('/members', async (req, res) => {
  const { organizationId } = scopeOf(req);
  const query = parse(membersQuerySchema, req.query);

  const where = {
    organizationId,
    role: query.role ? query.role : { in: [...STAFF_ROLES] },
    ...(query.status ? { status: query.status } : {}),
    ...(query.classId ? { classId: query.classId } : {}),
    ...(query.search
      ? {
          OR: [
            { user: { fullName: matches(query.search) } },
            { user: { phone: matches(query.search) } },
            { user: { email: matches(query.search) } },
          ],
        }
      : {}),
  };
  const [total, members] = await Promise.all([
    prisma.membership.count({ where }),
    prisma.membership.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (query.page - 1) * school.PAGE_SIZE,
      take: school.PAGE_SIZE,
      select: memberSelect,
    }),
  ]);
  res.json({ members: members.map(memberView), page: query.page, pageSize: school.PAGE_SIZE, total });
});

/** PATCH /api/school-admin/teachers/:membershipId : assign a teacher to a class. */
schoolAdminRouter.patch('/teachers/:membershipId', async (req, res) => {
  const { organizationId } = scopeOf(req);
  const membershipId = idParam(req.params['membershipId'], 'membership');
  const { classId } = parse(z.strictObject({ classId: z.number('Select the class.').int().positive() }), req.body);

  const schoolClass = await prisma.schoolClass.findFirst({ where: { id: classId, organizationId }, select: { id: true } });
  if (!schoolClass) throw badRequest('CLASS_NOT_IN_SCHOOL', 'That class does not belong to your school.');

  const { count } = await prisma.membership.updateMany({
    where: { id: membershipId, organizationId, role: 'teacher' },
    // The admin's decision replaces any move the teacher had asked for.
    data: { classId, requestedClassId: null, changeRequestedAt: null },
  });
  if (count === 0) throw notFound('MEMBER_NOT_FOUND', 'That teacher was not found in your school.');

  void audit('school.teacher_assigned', requestContext(req), { userId: authOf(req).userId, metadata: { membershipId, classId } });
  res.json({ member: memberView(await findMember(membershipId)) });
});

const postingSchema = z
  .strictObject({
    assignedGate: z.string().trim().min(1).max(60).nullable().optional(),
    shift: z.string().trim().min(1).max(60).nullable().optional(),
  })
  .refine((value) => value.assignedGate !== undefined || value.shift !== undefined, 'Send the gate or the shift.');

/** PATCH /api/school-admin/security/:membershipId : set a security officer's gate and shift. */
schoolAdminRouter.patch('/security/:membershipId', async (req, res) => {
  const { organizationId } = scopeOf(req);
  const membershipId = idParam(req.params['membershipId'], 'membership');
  const input = parse(postingSchema, req.body);

  const { count } = await prisma.membership.updateMany({
    where: { id: membershipId, organizationId, role: 'school_security' },
    data: {
      ...(input.assignedGate !== undefined ? { assignedGate: input.assignedGate } : {}),
      ...(input.shift !== undefined ? { shift: input.shift } : {}),
    },
  });
  if (count === 0) throw notFound('MEMBER_NOT_FOUND', 'That security officer was not found in your school.');
  res.json({ member: memberView(await findMember(membershipId)) });
});

const gateSettingsSchema = z.strictObject({
  codeEnabled: z.boolean().optional(),
  faceEnabled: z.boolean().optional(),
  defaultMethod: z.enum(['code', 'face']).optional(),
  faceThreshold: z.number().finite().min(-1).max(1).optional(),
  faceMargin: z.number().finite().min(0).max(1).optional(),
}).refine((value) => Object.keys(value).length > 0, 'Send at least one setting.');

schoolAdminRouter.patch('/gate-settings', async (req, res) => {
  res.json(await biometric.updateGateSettings(authOf(req), scopeOf(req), parse(gateSettingsSchema, req.body), requestContext(req)));
});

schoolAdminRouter.patch('/members/:membershipId/biometric-permission', async (req, res) => {
  const { canEnrolBiometrics } = parse(z.strictObject({ canEnrolBiometrics: z.boolean() }), req.body);
  res.json(await biometric.setMemberPermission(authOf(req), scopeOf(req), idParam(req.params['membershipId'], 'membership'), canEnrolBiometrics, requestContext(req)));
});

// ---------------------------------------------------------------------------
// Create a user: the admin sets up a teacher, parent or security officer
// ---------------------------------------------------------------------------

const newUserFields = {
  fullName: z.string('Full name is required.').trim().min(2, 'Full name is required.').max(120),
  email: emailSchema,
  phone: phoneSchema.optional(),
  /** A starting password. The user is asked to choose their own at first sign-in. */
  password: z.string('Password is required.').min(1, 'Password is required.').max(PASSWORD_MAX_LENGTH),
};

const createUserSchema = z.discriminatedUnion('role', [
  z.strictObject({
    ...newUserFields,
    role: z.literal('teacher'),
    classId: z.number('Select the class.').int().positive('Select the class.'),
  }),
  z.strictObject({ ...newUserFields, role: z.literal('parent') }),
  z.strictObject({
    ...newUserFields,
    role: z.literal('school_security'),
    assignedGate: z.string().trim().min(1).max(60).optional(),
    shift: z.string().trim().min(1).max(60).optional(),
  }),
]);

/**
 * POST /api/school-admin/users : create a teacher, parent or security officer
 * who is active straight away. The password is hashed like any other and
 * cannot be read back by anyone.
 */
schoolAdminRouter.post('/users', async (req, res) => {
  const auth = authOf(req);
  const { organizationId } = scopeOf(req);
  const input = parse(createUserSchema, req.body);

  const weakness = passwordWeakness(input.password, { email: input.email, fullName: input.fullName });
  if (weakness) throw badRequest('WEAK_PASSWORD', weakness);

  // An existing person keeps control of their own account: they register for
  // the school themselves rather than being attached to it by someone else.
  if (await prisma.user.findUnique({ where: { email: input.email }, select: { id: true } })) {
    throw conflict(
      'EMAIL_IN_USE',
      'This email already has a Hentory account. Ask them to sign in and register for your school.',
    );
  }
  if (input.phone && (await prisma.user.findUnique({ where: { phone: input.phone }, select: { id: true } }))) {
    throw conflict('PHONE_IN_USE', 'This phone number is already linked to another account.');
  }

  let classId: number | null = null;
  if (input.role === 'teacher') {
    const schoolClass = await prisma.schoolClass.findFirst({
      where: { id: input.classId, organizationId },
      select: { id: true },
    });
    if (!schoolClass) throw badRequest('CLASS_NOT_IN_SCHOOL', 'That class does not belong to your school.');
    classId = schoolClass.id;
  }

  const passwordHash = await hashPassword(input.password);

  try {
    const membershipId = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          fullName: input.fullName,
          email: input.email,
          phone: input.phone ?? null,
          passwordHash,
          mustChangePassword: true,
          // The admin vouches for this address; the user confirms it by signing in.
          emailVerifiedAt: new Date(),
        },
      });
      const membership = await tx.membership.create({
        data: {
          userId: user.id,
          organizationId,
          role: input.role,
          status: 'active',
          classId,
          assignedGate: input.role === 'school_security' ? (input.assignedGate ?? null) : null,
          shift: input.role === 'school_security' ? (input.shift ?? null) : null,
          reviewedById: auth.userId,
          reviewedAt: new Date(),
        },
      });
      return membership.id;
    });

    void audit('school.user_created', requestContext(req), {
      userId: auth.userId,
      metadata: { organizationId, membershipId, role: input.role },
    });
    res.status(201).json({ member: memberView(await findMember(membershipId)) });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw conflict('EMAIL_IN_USE', 'An account with this email or phone number already exists.');
    }
    throw error;
  }
});
