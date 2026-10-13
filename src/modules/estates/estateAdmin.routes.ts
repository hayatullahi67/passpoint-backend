import { Router } from 'express';
import { z } from 'zod';
import { audit, requestContext } from '../../lib/audit.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { notifyMembers } from '../../lib/notify.js';
import { isUniqueViolation, prisma } from '../../lib/prisma.js';
import { authenticate, authOf, requireRole, scopeOf } from '../../middleware/authenticate.js';
import { idParam, parse } from '../../middleware/validate.js';
import { emailSchema, phoneSchema } from '../auth/auth.schemas.js';
import { hashPassword, PASSWORD_MAX_LENGTH, passwordWeakness } from '../auth/password.js';

/**
 * Estate admin: upload the streets and houses residents choose from at
 * sign-up. Every query is limited to the estate in the verified token, so an
 * id from another estate never matches.
 */
export const estateAdminRouter = Router();

estateAdminRouter.use(authenticate, requireRole('estate_admin'));

const name = (label: string, max: number) => z.string(`${label} is required.`).trim().min(1, `${label} is required.`).max(max);

/** GET /api/estate-admin/streets : every street with its houses and how many residents each has. */
estateAdminRouter.get('/streets', async (req, res) => {
  const { organizationId } = scopeOf(req);
  const streets = await prisma.street.findMany({
    where: { organizationId },
    orderBy: { name: 'asc' },
    select: {
      id: true,
      name: true,
      houses: {
        orderBy: { number: 'asc' },
        select: { id: true, number: true, _count: { select: { residents: { where: { status: 'active' } } } } },
      },
    },
  });

  res.json({
    streets: streets.map((street) => ({
      id: street.id,
      name: street.name,
      houses: street.houses.map((house) => ({
        id: house.id,
        number: house.number,
        residentCount: house._count.residents,
      })),
    })),
  });
});

const streetSchema = z.strictObject({
  name: name('Street name', 100),
  /** Optional: add the street's houses in the same request. */
  houses: z.array(name('House number', 50)).max(500).optional(),
});

/** POST /api/estate-admin/streets : add a street, optionally with its houses. */
estateAdminRouter.post('/streets', async (req, res) => {
  const { organizationId } = scopeOf(req);
  const input = parse(streetSchema, req.body);
  const houseNumbers = [...new Set(input.houses ?? [])];

  try {
    const street = await prisma.$transaction(async (tx) => {
      const created = await tx.street.create({ data: { organizationId, name: input.name } });
      if (houseNumbers.length > 0) {
        await tx.house.createMany({
          data: houseNumbers.map((number) => ({ organizationId, streetId: created.id, number })),
          skipDuplicates: true,
        });
      }
      return tx.street.findUniqueOrThrow({
        where: { id: created.id },
        select: { id: true, name: true, houses: { orderBy: { number: 'asc' }, select: { id: true, number: true } } },
      });
    });

    void audit('estate.street_added', requestContext(req), {
      userId: authOf(req).userId,
      metadata: { organizationId, streetId: street.id, houses: street.houses.length },
    });
    res.status(201).json({ street });
  } catch (error) {
    if (isUniqueViolation(error)) throw conflict('STREET_EXISTS', 'This estate already has a street with that name.');
    throw error;
  }
});

const housesSchema = z.strictObject({
  houses: z.array(name('House number', 50)).min(1, 'Enter at least one house.').max(500),
});

/** POST /api/estate-admin/streets/:streetId/houses : add houses to a street; ones that already exist are skipped. */
estateAdminRouter.post('/streets/:streetId/houses', async (req, res) => {
  const { organizationId } = scopeOf(req);
  const streetId = idParam(req.params['streetId'], 'street');
  const houseNumbers = [...new Set(parse(housesSchema, req.body).houses)];

  const street = await prisma.street.findFirst({ where: { id: streetId, organizationId }, select: { id: true } });
  if (!street) throw notFound('STREET_NOT_FOUND', 'That street was not found in your estate.');

  const { count } = await prisma.house.createMany({
    data: houseNumbers.map((number) => ({ organizationId, streetId, number })),
    skipDuplicates: true,
  });
  const houses = await prisma.house.findMany({
    where: { streetId },
    orderBy: { number: 'asc' },
    select: { id: true, number: true },
  });

  void audit('estate.houses_added', requestContext(req), {
    userId: authOf(req).userId,
    metadata: { organizationId, streetId, added: count },
  });
  res.status(201).json({ added: count, skipped: houseNumbers.length - count, houses });
});

/** DELETE /api/estate-admin/houses/:houseId : only when nobody is registered to the house. */
estateAdminRouter.delete('/houses/:houseId', async (req, res) => {
  const { organizationId } = scopeOf(req);
  const houseId = idParam(req.params['houseId'], 'house');

  const house = await prisma.house.findFirst({
    where: { id: houseId, organizationId },
    select: { id: true, _count: { select: { residents: true, passes: true } } },
  });
  if (!house) throw notFound('HOUSE_NOT_FOUND', 'That house was not found in your estate.');
  if (house._count.residents > 0) {
    throw conflict('HOUSE_IN_USE', 'Residents are registered to this house, so it cannot be removed.');
  }
  if (house._count.passes > 0) {
    throw conflict('HOUSE_IN_USE', 'This house has visitor records, so it cannot be removed.');
  }

  await prisma.house.delete({ where: { id: houseId } });
  res.status(204).end();
});

/** DELETE /api/estate-admin/streets/:streetId : only when nobody is registered to any of its houses. */
estateAdminRouter.delete('/streets/:streetId', async (req, res) => {
  const { organizationId } = scopeOf(req);
  const streetId = idParam(req.params['streetId'], 'street');

  const street = await prisma.street.findFirst({ where: { id: streetId, organizationId }, select: { id: true } });
  if (!street) throw notFound('STREET_NOT_FOUND', 'That street was not found in your estate.');

  const residents = await prisma.membership.count({ where: { house: { streetId } } });
  if (residents > 0) {
    throw conflict('STREET_IN_USE', 'Residents are registered on this street, so it cannot be removed.');
  }
  const passes = await prisma.visitorPass.count({ where: { house: { streetId } } });
  if (passes > 0) {
    throw conflict('STREET_IN_USE', 'Houses on this street have visitor records, so it cannot be removed.');
  }

  await prisma.street.delete({ where: { id: streetId } });
  res.status(204).end();
});

// ---------------------------------------------------------------------------
// Members: residents and security officers
// ---------------------------------------------------------------------------

const memberSelect = {
  id: true,
  role: true,
  status: true,
  assignedGate: true,
  shift: true,
  createdAt: true,
  user: { select: { id: true, fullName: true, email: true, phone: true, lastLoginAt: true } },
  house: { select: { id: true, number: true, street: { select: { id: true, name: true } } } },
} as const;

const membersQuerySchema = z.strictObject({
  role: z.enum(['resident', 'estate_security']).optional(),
  status: z.enum(['pending', 'active', 'rejected', 'suspended']).optional(),
  streetId: z.coerce.number().int().positive().optional(),
  search: z.string().trim().min(1).max(100).optional(),
  page: z.coerce.number().int().min(1).max(1000).default(1),
});

const MEMBERS_PAGE_SIZE = 20;

/** GET /api/estate-admin/members?role=&status=&streetId=&search=&page= : residents directory and security roster. */
estateAdminRouter.get('/members', async (req, res) => {
  const { organizationId } = scopeOf(req);
  const query = parse(membersQuerySchema, req.query);

  const where = {
    organizationId,
    role: query.role ? query.role : { in: ['resident', 'estate_security'] as ('resident' | 'estate_security')[] },
    ...(query.status ? { status: query.status } : {}),
    ...(query.streetId ? { house: { streetId: query.streetId } } : {}),
    ...(query.search
      ? {
          OR: [
            { user: { fullName: { contains: query.search, mode: 'insensitive' as const } } },
            { user: { phone: { contains: query.search, mode: 'insensitive' as const } } },
            { user: { email: { contains: query.search, mode: 'insensitive' as const } } },
            { house: { number: { contains: query.search, mode: 'insensitive' as const } } },
          ],
        }
      : {}),
  };
  const [total, members] = await Promise.all([
    prisma.membership.count({ where }),
    prisma.membership.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (query.page - 1) * MEMBERS_PAGE_SIZE,
      take: MEMBERS_PAGE_SIZE,
      select: memberSelect,
    }),
  ]);
  res.json({ members, page: query.page, pageSize: MEMBERS_PAGE_SIZE, total });
});

const postingSchema = z
  .strictObject({
    assignedGate: z.string().trim().min(1).max(60).nullable().optional(),
    shift: z.string().trim().min(1).max(60).nullable().optional(),
  })
  .refine((value) => value.assignedGate !== undefined || value.shift !== undefined, 'Send the gate or the shift.');

/** PATCH /api/estate-admin/security/:membershipId : set a security officer's gate and shift. */
estateAdminRouter.patch('/security/:membershipId', async (req, res) => {
  const { organizationId } = scopeOf(req);
  const membershipId = idParam(req.params['membershipId'], 'membership');
  const input = parse(postingSchema, req.body);

  const { count } = await prisma.membership.updateMany({
    where: { id: membershipId, organizationId, role: 'estate_security' },
    data: {
      ...(input.assignedGate !== undefined ? { assignedGate: input.assignedGate } : {}),
      ...(input.shift !== undefined ? { shift: input.shift } : {}),
    },
  });
  if (count === 0) throw notFound('MEMBER_NOT_FOUND', 'That security officer was not found in your estate.');

  const member = await prisma.membership.findUniqueOrThrow({ where: { id: membershipId }, select: memberSelect });
  res.json({ member });
});

// ---------------------------------------------------------------------------
// Create a user: the admin sets up a resident or security officer directly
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
    role: z.literal('resident'),
    streetId: z.number('Select the street.').int().positive('Select the street.'),
    houseId: z.number('Select the house.').int().positive('Select the house.'),
  }),
  z.strictObject({
    ...newUserFields,
    role: z.literal('estate_security'),
    assignedGate: z.string().trim().min(1).max(60).optional(),
    shift: z.string().trim().min(1).max(60).optional(),
  }),
]);

/**
 * POST /api/estate-admin/users : create a resident or security officer who is
 * active straight away. The password is hashed like any other and cannot be
 * read back by anyone.
 */
estateAdminRouter.post('/users', async (req, res) => {
  const auth = authOf(req);
  const { organizationId } = scopeOf(req);
  const input = parse(createUserSchema, req.body);

  const weakness = passwordWeakness(input.password, { email: input.email, fullName: input.fullName });
  if (weakness) throw badRequest('WEAK_PASSWORD', weakness);

  // An existing person keeps control of their own account: they register for
  // the estate themselves rather than being attached to it by someone else.
  if (await prisma.user.findUnique({ where: { email: input.email }, select: { id: true } })) {
    throw conflict(
      'EMAIL_IN_USE',
      'This email already has a PassPoint account. Ask them to sign in and register for your estate.',
    );
  }
  if (input.phone && (await prisma.user.findUnique({ where: { phone: input.phone }, select: { id: true } }))) {
    throw conflict('PHONE_IN_USE', 'This phone number is already linked to another account.');
  }

  let houseId: number | null = null;
  if (input.role === 'resident') {
    const house = await prisma.house.findFirst({
      where: { id: input.houseId, streetId: input.streetId, organizationId },
      select: { id: true },
    });
    if (!house) throw badRequest('HOUSE_NOT_IN_ESTATE', 'That street or house does not belong to your estate.');
    houseId = house.id;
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
          houseId,
          assignedGate: input.role === 'estate_security' ? (input.assignedGate ?? null) : null,
          shift: input.role === 'estate_security' ? (input.shift ?? null) : null,
          reviewedById: auth.userId,
          reviewedAt: new Date(),
        },
      });
      return membership.id;
    });

    void audit('estate.user_created', requestContext(req), {
      userId: auth.userId,
      metadata: { organizationId, membershipId, role: input.role },
    });
    const member = await prisma.membership.findUniqueOrThrow({ where: { id: membershipId }, select: memberSelect });
    res.status(201).json({ member });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw conflict('EMAIL_IN_USE', 'An account with this email or phone number already exists.');
    }
    throw error;
  }
});

// ---------------------------------------------------------------------------
// Notices to everyone in the estate
// ---------------------------------------------------------------------------

const noticeSchema = z.strictObject({
  title: z.string('Title is required.').trim().min(2, 'Title is required.').max(150),
  message: z.string('Message is required.').trim().min(2, 'Message is required.').max(2000),
});

/** POST /api/estate-admin/notices : post a notice residents and security can read. */
estateAdminRouter.post('/notices', async (req, res) => {
  const auth = authOf(req);
  const { organizationId } = scopeOf(req);
  const input = parse(noticeSchema, req.body);

  const notice = await prisma.notice.create({
    data: { organizationId, createdById: auth.userId, ...input },
    select: { id: true, title: true, message: true, createdAt: true },
  });
  await notifyMembers(
    organizationId,
    [],
    { type: 'notice.posted', title: notice.title, body: notice.message, data: { noticeId: notice.id } },
    { exceptUserId: auth.userId },
  );
  void audit('estate.notice_posted', requestContext(req), { userId: auth.userId, metadata: { noticeId: notice.id } });
  res.status(201).json({ notice });
});

/** DELETE /api/estate-admin/notices/:noticeId */
estateAdminRouter.delete('/notices/:noticeId', async (req, res) => {
  const { organizationId } = scopeOf(req);
  const noticeId = idParam(req.params['noticeId'], 'notice');

  const { count } = await prisma.notice.deleteMany({ where: { id: noticeId, organizationId } });
  if (count === 0) throw notFound('NOTICE_NOT_FOUND', 'That notice was not found.');
  res.status(204).end();
});
