import { Router } from 'express';
import { z } from 'zod';
import {
  describeRole,
  ORGANIZATION_ADMIN_ROLES,
  ORGANIZATION_TYPE_KEYS,
  ROLE_KEYS,
} from '../../config/organizationTypes.js';
import { audit, requestContext } from '../../lib/audit.js';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { features } from '../../lib/features.js';
import { notifyUsers } from '../../lib/notify.js';
import { startOfLocalDay } from '../../lib/codes.js';
import { prisma } from '../../lib/prisma.js';
import { matches } from '../../lib/search.js';
import { getSettings, SETTING_RULES, updateSettings } from '../../lib/settings.js';
import { authenticate, authOf, requireSuperAdmin } from '../../middleware/authenticate.js';
import { accountLimiter } from '../../middleware/rateLimiters.js';
import { idParam, parse } from '../../middleware/validate.js';
import { hashPassword, PASSWORD_MAX_LENGTH, passwordWeakness } from '../auth/password.js';
import { clearFailedAttempts } from '../auth/throttle.js';

/**
 * Platform super admin: oversight of every organisation and user. Each route
 * re-checks in the database that the caller is still a super admin.
 */
export const adminRouter = Router();

adminRouter.use(authenticate, requireSuperAdmin);

const page = z.coerce.number().int().min(1).max(10_000).default(1);
const search = z.string().trim().min(1).max(100).optional();
const PAGE_SIZE = 20;

function startOfToday(): Date {
  return startOfLocalDay();
}

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------

/** GET /api/admin/dashboard : platform totals. */
adminRouter.get('/dashboard', async (_req, res) => {
  const today = startOfToday();
  const [users, organizations, pendingMemberships, entriesToday, signInsToday, awaiting] = await Promise.all([
    prisma.user.groupBy({ by: ['status'], _count: { _all: true } }),
    prisma.organization.groupBy({ by: ['type', 'status'], _count: { _all: true } }),
    prisma.membership.count({ where: { status: 'pending' } }),
    prisma.gateLog.count({ where: { action: 'entry', result: 'success', createdAt: { gte: today } } }),
    prisma.auditLog.count({ where: { action: 'login.success', createdAt: { gte: today } } }),
    prisma.organization.findMany({
      where: { status: 'pending' },
      orderBy: { createdAt: 'asc' },
      take: 5,
      select: { id: true, type: true, name: true, createdAt: true, createdBy: { select: { fullName: true, email: true } } },
    }),
  ]);

  const userCount = (status: string) => users.find((row) => row.status === status)?._count._all ?? 0;
  const byType = Object.fromEntries(
    ORGANIZATION_TYPE_KEYS.map((type) => {
      const rows = organizations.filter((row) => row.type === type);
      const count = (status: string) => rows.find((row) => row.status === status)?._count._all ?? 0;
      return [
        type,
        {
          total: rows.reduce((sum, row) => sum + row._count._all, 0),
          active: count('active'),
          pending: count('pending'),
          suspended: count('suspended'),
          rejected: count('rejected'),
        },
      ];
    }),
  );

  res.json({
    users: { total: userCount('active') + userCount('suspended'), active: userCount('active'), suspended: userCount('suspended') },
    organizations: {
      total: organizations.reduce((sum, row) => sum + row._count._all, 0),
      pending: organizations.filter((row) => row.status === 'pending').reduce((sum, row) => sum + row._count._all, 0),
      ...byType,
    },
    pendingMemberships,
    today: { gateEntries: entriesToday, signIns: signInsToday },
    /** The organisations that have waited longest for activation. */
    awaitingActivation: awaiting.map(({ createdBy, ...organization }) => ({ ...organization, admin: createdBy })),
  });
});

// ---------------------------------------------------------------------------
// Organisations
// ---------------------------------------------------------------------------

const organizationsQuerySchema = z.strictObject({
  status: z.enum(['pending', 'active', 'suspended', 'rejected']).optional(),
  type: z.enum(ORGANIZATION_TYPE_KEYS).optional(),
  search,
  page,
});

/** GET /api/admin/organizations?status=&type=&search=&page= */
adminRouter.get('/organizations', async (req, res) => {
  const query = parse(organizationsQuerySchema, req.query);
  const where = {
    ...(query.status ? { status: query.status } : {}),
    ...(query.type ? { type: query.type } : {}),
    ...(query.search ? { name: matches(query.search) } : {}),
  };
  const [total, organizations] = await Promise.all([
    prisma.organization.count({ where }),
    prisma.organization.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (query.page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: {
        createdBy: { select: { id: true, fullName: true, email: true, phone: true, emailVerifiedAt: true } },
        _count: { select: { memberships: true } },
      },
    }),
  ]);

  res.json({
    organizations: organizations.map(({ _count, createdBy, createdById: _createdById, ...organization }) => ({
      ...organization,
      admin: createdBy,
      memberCount: _count.memberships,
    })),
    page: query.page,
    pageSize: PAGE_SIZE,
    total,
  });
});

/** GET /api/admin/organizations/:organizationId : one organisation with its members and a count per role. */
adminRouter.get('/organizations/:organizationId', async (req, res) => {
  const organizationId = idParam(req.params['organizationId'], 'organisation');
  const organization = await prisma.organization.findUnique({
    where: { id: organizationId },
    include: { createdBy: { select: { id: true, fullName: true, email: true, phone: true } } },
  });
  if (!organization) throw notFound('ORGANIZATION_NOT_FOUND', 'That organisation was not found.');

  const [members, streets, houses, classes, passes] = await Promise.all([
    prisma.membership.findMany({
      where: { organizationId },
      orderBy: { createdAt: 'asc' },
      take: 500,
      select: {
        id: true,
        role: true,
        status: true,
        createdAt: true,
        user: { select: { id: true, fullName: true, email: true, phone: true, status: true } },
      },
    }),
    prisma.street.count({ where: { organizationId } }),
    prisma.house.count({ where: { organizationId } }),
    prisma.schoolClass.count({ where: { organizationId } }),
    prisma.visitorPass.count({ where: { organizationId } }),
  ]);

  const roleBreakdown: Record<string, number> = {};
  for (const member of members) roleBreakdown[member.role] = (roleBreakdown[member.role] ?? 0) + 1;

  const { createdBy, createdById: _createdById, ...details } = organization;
  res.json({
    organization: { ...details, admin: createdBy },
    roleBreakdown,
    counts: { members: members.length, streets, houses, classes, visitorCodes: passes },
    members: members.map((member) => ({
      ...member,
      roleLabel: describeRole(organization.type, member.role),
    })),
  });
});

const organizationStatusSchema = z.strictObject({
  status: z.enum(['active', 'suspended', 'rejected']),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
  durationValue: z.number().int().positive().max(10000).optional(),
  durationUnit: z.enum(['hours', 'days', 'weeks', 'months', 'years']).optional(),
});

/** PATCH /api/admin/organizations/:organizationId/status : activate, suspend or reject. */
adminRouter.patch('/organizations/:organizationId/status', async (req, res) => {
  const organizationId = idParam(req.params['organizationId'], 'organisation');
  const { status, expiresAt, durationValue, durationUnit } = parse(organizationStatusSchema, req.body);
  const auth = authOf(req);

  const parsedExpiresAt = expiresAt ? new Date(expiresAt) : null;
  if (status === 'active' && parsedExpiresAt && parsedExpiresAt <= new Date()) {
    throw badRequest('INVALID_EXPIRATION', 'Plan expiration must be in the future.');
  }

  const organization = await prisma.$transaction(async (tx) => {
    const existing = await tx.organization.findUnique({
      where: { id: organizationId },
      include: { createdBy: { select: { emailVerifiedAt: true } } },
    });
    if (!existing) throw notFound('ORGANIZATION_NOT_FOUND', 'That organisation was not found.');
    if (status === 'active' && features.requireEmailVerification && !existing.createdBy.emailVerifiedAt) {
      throw conflict('EMAIL_NOT_VERIFIED', 'The admin who registered this organisation has not confirmed their email address yet.');
    }

    const updated = await tx.organization.update({
      where: { id: organizationId },
      data: status === 'active' ? { status, expiresAt: parsedExpiresAt } : { status },
    });

    // The admin who registered the organisation is approved (or not) along with it.
    await tx.membership.updateMany({
      where: { organizationId, userId: existing.createdById, role: { in: ORGANIZATION_ADMIN_ROLES } },
      data: { status, reviewedById: auth.userId, reviewedAt: new Date() },
    });

    if (status !== 'active') {
      // Nobody keeps working inside an organisation that is no longer active.
      await tx.refreshToken.updateMany({
        where: { membership: { organizationId }, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
    return updated;
  });

  await notifyUsers([organization.createdById], {
    type: `organization.${status === 'active' ? 'activated' : status}`,
    title: status === 'active' ? `${organization.name} is now active` : `${organization.name} was ${status}`,
    body:
      status === 'active'
        ? parsedExpiresAt
          ? `Hentory activated your organisation until ${parsedExpiresAt.toUTCString()}. You can now sign in and set it up.`
          : 'Hentory activated your organisation. You can now sign in and set it up.'
        : `Hentory marked your organisation as ${status}. Contact support if you have questions.`,
    organizationId,
  });
  void audit('organization.status_changed', requestContext(req), {
    userId: auth.userId,
    metadata: {
      organizationId,
      name: organization.name,
      status,
      ...(parsedExpiresAt ? { expiresAt: parsedExpiresAt.toISOString(), durationValue, durationUnit } : {}),
    },
  });
  res.json({ organization: { id: organization.id, name: organization.name, status: organization.status } });
});

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

const userSelect = {
  id: true,
  fullName: true,
  email: true,
  phone: true,
  status: true,
  isSuperAdmin: true,
  mustChangePassword: true,
  emailVerifiedAt: true,
  lastLoginAt: true,
  createdAt: true,
  memberships: {
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      role: true,
      status: true,
      organization: { select: { id: true, type: true, name: true, status: true } },
    },
  },
} as const;

type UserRow = Awaited<ReturnType<typeof findUser>>;

function findUser(userId: number) {
  return prisma.user.findUnique({ where: { id: userId }, select: userSelect });
}

// The password hash is never selected, so it cannot leak through this view.
function userView(user: NonNullable<UserRow>) {
  return {
    ...user,
    memberships: user.memberships.map((membership) => ({
      ...membership,
      roleLabel: describeRole(membership.organization.type, membership.role),
    })),
  };
}

const usersQuerySchema = z.strictObject({
  role: z.enum(ROLE_KEYS).optional(),
  status: z.enum(['active', 'suspended']).optional(),
  organizationId: z.coerce.number().int().positive().optional(),
  search,
  page,
});

/** GET /api/admin/users?role=&status=&organizationId=&search=&page= : everyone on the platform. */
adminRouter.get('/users', async (req, res) => {
  const query = parse(usersQuerySchema, req.query);
  const membershipFilter = {
    ...(query.role ? { role: query.role } : {}),
    ...(query.organizationId ? { organizationId: query.organizationId } : {}),
  };
  const where = {
    ...(query.status ? { status: query.status } : {}),
    ...(query.role || query.organizationId ? { memberships: { some: membershipFilter } } : {}),
    ...(query.search
      ? {
          OR: [
            { fullName: matches(query.search) },
            { email: matches(query.search) },
            { phone: matches(query.search) },
          ],
        }
      : {}),
  };
  const [total, users] = await Promise.all([
    prisma.user.count({ where }),
    prisma.user.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (query.page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      select: userSelect,
    }),
  ]);
  res.json({ users: users.map(userView), page: query.page, pageSize: PAGE_SIZE, total });
});

/** GET /api/admin/users/:userId */
adminRouter.get('/users/:userId', async (req, res) => {
  const user = await findUser(idParam(req.params['userId'], 'user'));
  if (!user) throw notFound('USER_NOT_FOUND', 'That user was not found.');
  res.json({ user: userView(user) });
});

/**
 * The account a super admin is about to act on. Super admins are not managed
 * through the API: one compromised super admin must not be able to lock out
 * or take over the others (or themselves by mistake).
 */
async function manageableUser(userId: number) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw notFound('USER_NOT_FOUND', 'That user was not found.');
  if (user.isSuperAdmin) {
    throw forbidden('CANNOT_MANAGE_SUPER_ADMIN', 'Super admin accounts cannot be changed here.');
  }
  return user;
}

const userStatusSchema = z.strictObject({
  status: z.enum(['active', 'suspended']),
});

/** PATCH /api/admin/users/:userId/status : suspend or reactivate a user everywhere. */
adminRouter.patch('/users/:userId/status', async (req, res) => {
  const auth = authOf(req);
  const userId = idParam(req.params['userId'], 'user');
  const { status } = parse(userStatusSchema, req.body);
  const user = await manageableUser(userId);

  await prisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: userId }, data: { status } });
    if (status === 'suspended') {
      // Signed out of every device at once.
      await tx.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
    }
  });

  void audit('user.status_changed', requestContext(req), {
    userId: auth.userId,
    metadata: { targetUserId: userId, from: user.status, to: status },
  });
  res.json({ user: userView((await findUser(userId))!) });
});

const resetPasswordSchema = z.strictObject({
  newPassword: z.string('New password is required.').min(1, 'New password is required.').max(PASSWORD_MAX_LENGTH),
});

/**
 * POST /api/admin/users/:userId/reset-password : give a user a temporary
 * password. Nobody can read the old one; this replaces it. The user is
 * signed out everywhere and asked to choose their own at next sign-in.
 */
adminRouter.post('/users/:userId/reset-password', accountLimiter, async (req, res) => {
  const auth = authOf(req);
  const userId = idParam(req.params['userId'], 'user');
  const { newPassword } = parse(resetPasswordSchema, req.body);
  const user = await manageableUser(userId);

  const weakness = passwordWeakness(newPassword, { email: user.email, fullName: user.fullName });
  if (weakness) throw badRequest('WEAK_PASSWORD', weakness);

  const passwordHash = await hashPassword(newPassword);
  await prisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: userId }, data: { passwordHash, mustChangePassword: true } });
    await tx.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
  });
  // A locked-out user can sign in straight away with the new password.
  await clearFailedAttempts(user.email);
  if (user.phone) await clearFailedAttempts(user.phone);

  void audit('user.password_reset', requestContext(req), { userId: auth.userId, metadata: { targetUserId: userId } });
  res.json({ message: `Password reset for ${user.fullName}. They must choose a new one when they sign in.` });
});

// ---------------------------------------------------------------------------
// Audit log
// ---------------------------------------------------------------------------

const dateTime = z.iso.datetime({ offset: true }).transform((value) => new Date(value));

const auditQuerySchema = z.strictObject({
  /** Exact action, or a prefix ending in a dot such as "login." */
  action: z.string().trim().min(1).max(60).optional(),
  userId: z.coerce.number().int().positive().optional(),
  from: dateTime.optional(),
  to: dateTime.optional(),
  search,
  page,
});

function auditWhere(query: z.infer<typeof auditQuerySchema>) {
  return {
    ...(query.action ? { action: query.action.endsWith('.') ? { startsWith: query.action } : query.action } : {}),
    ...(query.userId ? { userId: query.userId } : {}),
    ...(query.from || query.to
      ? { createdAt: { ...(query.from ? { gte: query.from } : {}), ...(query.to ? { lte: query.to } : {}) } }
      : {}),
    ...(query.search
      ? {
          OR: [
            { action: matches(query.search) },
            { ip: matches(query.search) },
            { user: { fullName: matches(query.search) } },
            { user: { email: matches(query.search) } },
          ],
        }
      : {}),
  };
}

const auditInclude = { user: { select: { id: true, fullName: true, email: true } } } as const;

function parseMetadata(metadata: string | null): Record<string, unknown> | null {
  if (!metadata) return null;
  try {
    return JSON.parse(metadata) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** GET /api/admin/audit-logs?action=&userId=&from=&to=&search=&page= : sign-ins, lockouts, approvals, changes. */
adminRouter.get('/audit-logs', async (req, res) => {
  const query = parse(auditQuerySchema, req.query);
  const where = auditWhere(query);
  const [total, logs] = await Promise.all([
    prisma.auditLog.count({ where }),
    prisma.auditLog.findMany({
      where,
      orderBy: { id: 'desc' },
      skip: (query.page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: auditInclude,
    }),
  ]);
  res.json({
    logs: logs.map((log) => ({
      id: log.id,
      time: log.createdAt,
      action: log.action,
      user: log.user,
      ip: log.ip,
      userAgent: log.userAgent,
      metadata: parseMetadata(log.metadata),
    })),
    page: query.page,
    pageSize: PAGE_SIZE,
    total,
  });
});

const EXPORT_LIMIT = 5000;

/** Quotes a value for CSV and stops spreadsheet programs running it as a formula. */
function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

/** GET /api/admin/audit-logs/export : the same filters, as a CSV file (newest 5000 rows). */
adminRouter.get('/audit-logs/export', async (req, res) => {
  const query = parse(auditQuerySchema, req.query);
  const logs = await prisma.auditLog.findMany({
    where: auditWhere(query),
    orderBy: { id: 'desc' },
    take: EXPORT_LIMIT,
    include: auditInclude,
  });

  const rows = [
    ['id', 'time', 'action', 'user', 'email', 'ip', 'details'].map(csvCell).join(','),
    ...logs.map((log) =>
      [log.id, log.createdAt.toISOString(), log.action, log.user?.fullName, log.user?.email, log.ip, log.metadata]
        .map(csvCell)
        .join(','),
    ),
  ];

  void audit('audit.exported', requestContext(req), { userId: authOf(req).userId, metadata: { rows: logs.length } });
  res
    .set('Content-Type', 'text/csv; charset=utf-8')
    .set('Content-Disposition', `attachment; filename="hentory-audit-${new Date().toISOString().slice(0, 10)}.csv"`)
    .send(rows.join('\r\n'));
});

// ---------------------------------------------------------------------------
// Gate activity across every estate
// ---------------------------------------------------------------------------

const gateLogsQuerySchema = z.strictObject({
  organizationId: z.coerce.number().int().positive().optional(),
  result: z.enum(['success', 'denied']).optional(),
  page,
});

/** GET /api/admin/gate-logs?organizationId=&result=&page= */
adminRouter.get('/gate-logs', async (req, res) => {
  const query = parse(gateLogsQuerySchema, req.query);
  const where = {
    ...(query.organizationId ? { organizationId: query.organizationId } : {}),
    ...(query.result ? { result: query.result } : {}),
  };
  const [total, logs] = await Promise.all([
    prisma.gateLog.count({ where }),
    prisma.gateLog.findMany({
      where,
      orderBy: { id: 'desc' },
      skip: (query.page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      select: {
        id: true,
        createdAt: true,
        action: true,
        result: true,
        reason: true,
        code: true,
        organization: { select: { id: true, name: true } },
        officer: { select: { id: true, fullName: true } },
        pass: { select: { visitorName: true, createdByRole: true, createdBy: { select: { fullName: true } } } },
      },
    }),
  ]);
  res.json({
    logs: logs.map(({ createdAt, pass, ...log }) => ({
      ...log,
      time: createdAt,
      visitorName: pass?.visitorName ?? null,
      createdBy: pass ? { fullName: pass.createdBy.fullName, role: pass.createdByRole } : null,
    })),
    page: query.page,
    pageSize: PAGE_SIZE,
    total,
  });
});

// ---------------------------------------------------------------------------
// Platform settings
// ---------------------------------------------------------------------------

/** GET /api/admin/settings : the current rules and the range each may be set to. */
adminRouter.get('/settings', async (_req, res) => {
  res.json({ settings: await getSettings(), rules: SETTING_RULES });
});

const settingsSchema = z
  .strictObject({
    passMaxWindowDays: z
      .number()
      .int()
      .min(SETTING_RULES.passMaxWindowDays.min)
      .max(SETTING_RULES.passMaxWindowDays.max)
      .optional(),
    passMaxDaysAhead: z
      .number()
      .int()
      .min(SETTING_RULES.passMaxDaysAhead.min)
      .max(SETTING_RULES.passMaxDaysAhead.max)
      .optional(),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), 'Send at least one setting to change.');

/** PATCH /api/admin/settings */
adminRouter.patch('/settings', async (req, res) => {
  const changes = parse(settingsSchema, req.body);
  const before = await getSettings();
  const settings = await updateSettings(changes);

  void audit('settings.changed', requestContext(req), { userId: authOf(req).userId, metadata: { before, after: settings } });
  res.json({ settings, rules: SETTING_RULES });
});
