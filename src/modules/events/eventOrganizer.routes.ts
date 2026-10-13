import { Router } from 'express';
import { z } from 'zod';
import { audit, requestContext } from '../../lib/audit.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { notifyUsers } from '../../lib/notify.js';
import { isUniqueViolation, prisma } from '../../lib/prisma.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { authenticate, authOf, requireRole, scopeOf } from '../../middleware/authenticate.js';
import { idParam, parse } from '../../middleware/validate.js';
import { emailSchema, phoneSchema } from '../auth/auth.schemas.js';
import { hashPassword, PASSWORD_MAX_LENGTH, passwordWeakness } from '../auth/password.js';

/**
 * Event organiser: the security team. Every query is limited to the
 * organiser in the verified token.
 */
export const eventOrganizerRouter = Router();

eventOrganizerRouter.use(authenticate, requireRole('event_organizer'));

const PAGE_SIZE = 20;

const memberSelect = {
  id: true,
  role: true,
  status: true,
  assignedGate: true,
  createdAt: true,
  user: { select: { id: true, fullName: true, email: true, phone: true, lastLoginAt: true } },
  assignedEvent: { select: { id: true, title: true, startsAt: true, status: true } },
} satisfies Prisma.MembershipSelect;

async function memberView(membershipId: number) {
  const { assignedEvent, ...member } = await prisma.membership.findUniqueOrThrow({
    where: { id: membershipId },
    select: memberSelect,
  });
  // How many guests this officer has let in at the event they are working.
  const checkIns = assignedEvent
    ? await prisma.eventGateLog.count({
        where: { eventId: assignedEvent.id, officerId: member.user.id, action: 'check_in', result: 'success' },
      })
    : 0;
  return { ...member, event: assignedEvent, checkIns };
}

/** An active event of this organiser, for assigning staff to. */
async function assignableEvent(organizationId: number, eventId: number): Promise<number> {
  const event = await prisma.event.findFirst({ where: { id: eventId, organizationId }, select: { id: true, status: true } });
  if (!event) throw badRequest('EVENT_NOT_YOURS', 'That event does not belong to you.');
  if (event.status !== 'active') throw conflict('EVENT_NOT_ACTIVE', `That event is ${event.status}.`);
  return event.id;
}

const membersQuerySchema = z.strictObject({
  eventId: z.coerce.number().int().positive().optional(),
  status: z.enum(['pending', 'active', 'rejected', 'suspended']).optional(),
  search: z.string().trim().min(1).max(100).optional(),
  page: z.coerce.number().int().min(1).max(1000).default(1),
});

/** GET /api/event-organizer/members?eventId=&status=&search=&page= : the security team. */
eventOrganizerRouter.get('/members', async (req, res) => {
  const { organizationId } = scopeOf(req);
  const query = parse(membersQuerySchema, req.query);

  const where = {
    organizationId,
    role: 'event_security' as const,
    ...(query.status ? { status: query.status } : {}),
    ...(query.eventId ? { eventId: query.eventId } : {}),
    ...(query.search
      ? {
          OR: [
            { user: { fullName: { contains: query.search, mode: 'insensitive' as const } } },
            { user: { phone: { contains: query.search, mode: 'insensitive' as const } } },
            { user: { email: { contains: query.search, mode: 'insensitive' as const } } },
          ],
        }
      : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.membership.count({ where }),
    prisma.membership.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (query.page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      select: { id: true },
    }),
  ]);
  const members = await Promise.all(rows.map((row) => memberView(row.id)));
  res.json({ members, page: query.page, pageSize: PAGE_SIZE, total });
});

const postingSchema = z
  .strictObject({
    eventId: z.number('Select the event.').int().positive().optional(),
    assignedGate: z.string().trim().min(1).max(60).nullable().optional(),
  })
  .refine((value) => value.eventId !== undefined || value.assignedGate !== undefined, 'Send the event or the gate.');

/** PATCH /api/event-organizer/security/:membershipId : move an officer to another event, or set their gate. */
eventOrganizerRouter.patch('/security/:membershipId', async (req, res) => {
  const { organizationId } = scopeOf(req);
  const membershipId = idParam(req.params['membershipId'], 'membership');
  const input = parse(postingSchema, req.body);
  const eventId = input.eventId !== undefined ? await assignableEvent(organizationId, input.eventId) : undefined;

  const { count } = await prisma.membership.updateMany({
    where: { id: membershipId, organizationId, role: 'event_security' },
    data: {
      ...(eventId !== undefined ? { eventId } : {}),
      ...(input.assignedGate !== undefined ? { assignedGate: input.assignedGate } : {}),
    },
  });
  if (count === 0) throw notFound('MEMBER_NOT_FOUND', 'That security officer was not found in your team.');

  if (eventId !== undefined) {
    const assigned = await prisma.membership.findUnique({
      where: { id: membershipId },
      select: { userId: true, assignedEvent: { select: { title: true } } },
    });
    await notifyUsers([assigned?.userId], {
      type: 'event.assigned',
      title: 'You were assigned to an event',
      body: `You are now on the security team for ${assigned?.assignedEvent?.title ?? 'an event'}.`,
      organizationId,
      data: { eventId },
    });
  }
  void audit('event.security_assigned', requestContext(req), {
    userId: authOf(req).userId,
    metadata: { membershipId, ...(eventId !== undefined ? { eventId } : {}) },
  });
  res.json({ member: await memberView(membershipId) });
});

const createUserSchema = z.strictObject({
  fullName: z.string('Full name is required.').trim().min(2, 'Full name is required.').max(120),
  email: emailSchema,
  phone: phoneSchema.optional(),
  /** A starting password. The user is asked to choose their own at first sign-in. */
  password: z.string('Password is required.').min(1, 'Password is required.').max(PASSWORD_MAX_LENGTH),
  eventId: z.number('Select the event.').int().positive('Select the event.'),
  assignedGate: z.string().trim().min(1).max(60).optional(),
});

/**
 * POST /api/event-organizer/users : create a security officer for one of the
 * organiser's events, active straight away. The password is hashed like any
 * other and cannot be read back by anyone.
 */
eventOrganizerRouter.post('/users', async (req, res) => {
  const auth = authOf(req);
  const { organizationId } = scopeOf(req);
  const input = parse(createUserSchema, req.body);

  const weakness = passwordWeakness(input.password, { email: input.email, fullName: input.fullName });
  if (weakness) throw badRequest('WEAK_PASSWORD', weakness);

  // An existing person keeps control of their own account: they register for
  // the event themselves rather than being attached to it by someone else.
  if (await prisma.user.findUnique({ where: { email: input.email }, select: { id: true } })) {
    throw conflict(
      'EMAIL_IN_USE',
      'This email already has a PassPoint account. Ask them to sign in and register for your event.',
    );
  }
  if (input.phone && (await prisma.user.findUnique({ where: { phone: input.phone }, select: { id: true } }))) {
    throw conflict('PHONE_IN_USE', 'This phone number is already linked to another account.');
  }
  const eventId = await assignableEvent(organizationId, input.eventId);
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
          role: 'event_security',
          status: 'active',
          eventId,
          assignedGate: input.assignedGate ?? null,
          reviewedById: auth.userId,
          reviewedAt: new Date(),
        },
      });
      return membership.id;
    });

    void audit('event.user_created', requestContext(req), {
      userId: auth.userId,
      metadata: { organizationId, membershipId, eventId },
    });
    res.status(201).json({ member: await memberView(membershipId) });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw conflict('EMAIL_IN_USE', 'An account with this email or phone number already exists.');
    }
    throw error;
  }
});
