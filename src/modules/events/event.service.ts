import { audit, type RequestContext } from '../../lib/audit.js';
import { generateCode, normalizeCode } from '../../lib/codes.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { isUniqueViolation, prisma } from '../../lib/prisma.js';
import { readScan, signQr } from '../../lib/qr.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { AuthContext, MembershipScope } from '../auth/tokens.js';

export const PAGE_SIZE = 20;
/** Events one organiser may have open at a time. */
const MAX_ACTIVE_EVENTS = 100;

type Db = Prisma.TransactionClient;

// ---------------------------------------------------------------------------
// Who can reach which event
// ---------------------------------------------------------------------------

/** The event a security officer is assigned to, or null. */
async function assignedEventId(scope: MembershipScope): Promise<number | null> {
  const membership = await prisma.membership.findUnique({
    where: { id: scope.membershipId },
    select: { eventId: true },
  });
  return membership?.eventId ?? null;
}

/**
 * The organiser reaches every event of theirs. A security officer reaches
 * only the one event they are assigned to. Always inside the organiser in
 * the token, so another organiser's event simply does not exist here.
 */
async function reachableEvents(scope: MembershipScope): Promise<Prisma.EventWhereInput> {
  const organizationId = scope.organizationId;
  if (scope.role === 'event_organizer') return { organizationId };
  // -1 matches nothing: an officer with no assignment sees no event.
  return { organizationId, id: (await assignedEventId(scope)) ?? -1 };
}

async function findEvent(scope: MembershipScope, eventId: number) {
  const event = await prisma.event.findFirst({ where: { AND: [{ id: eventId }, await reachableEvents(scope)] } });
  if (!event) throw notFound('EVENT_NOT_FOUND', 'That event was not found.');
  return event;
}

// ---------------------------------------------------------------------------
// Numbers for one event
// ---------------------------------------------------------------------------

/**
 * Head counts for an event. Each invitation counts as the guest plus the
 * extra people they may bring, because that is what fills the venue.
 */
async function eventStats(db: Db, event: { id: number; capacity: number }) {
  const groups = await db.invitation.groupBy({
    by: ['status'],
    where: { eventId: event.id },
    _count: { _all: true },
    _sum: { guestsAllowed: true },
  });
  const of = (status: string) => {
    const group = groups.find((row) => row.status === status);
    const invitations = group?._count._all ?? 0;
    return { invitations, people: invitations + (group?._sum.guestsAllowed ?? 0) };
  };
  const waiting = of('invited');
  const arrived = of('checked_in');

  return {
    capacity: event.capacity,
    invitations: waiting.invitations + arrived.invitations,
    /** Everyone invited, including the people guests may bring. */
    invitedPeople: waiting.people + arrived.people,
    checkedInInvitations: arrived.invitations,
    checkedInPeople: arrived.people,
    /** Invited but not yet at the door. */
    expectedInvitations: waiting.invitations,
    expectedPeople: waiting.people,
    /** Room left for new invitations. */
    spacesLeft: Math.max(event.capacity - waiting.people - arrived.people, 0),
    cancelledInvitations: of('cancelled').invitations,
  };
}

type EventRow = Prisma.EventGetPayload<object>;

function eventView(event: EventRow) {
  return {
    id: event.id,
    title: event.title,
    type: event.type,
    startsAt: event.startsAt,
    venue: event.venue,
    capacity: event.capacity,
    status: event.status,
    createdAt: event.createdAt,
  };
}

// ---------------------------------------------------------------------------
// Events (organiser)
// ---------------------------------------------------------------------------

export interface EventInput {
  title: string;
  type: 'wedding' | 'conference' | 'concert' | 'private_party' | 'corporate_gala' | 'other';
  startsAt: Date;
  venue: string;
  capacity: number;
}

export async function createEvent(auth: AuthContext, scope: MembershipScope, input: EventInput, context: RequestContext) {
  if (input.startsAt <= new Date()) {
    throw badRequest('EVENT_IN_THE_PAST', 'The event date and time must be in the future.');
  }
  const open = await prisma.event.count({ where: { organizationId: scope.organizationId, status: 'active' } });
  if (open >= MAX_ACTIVE_EVENTS) {
    throw new AppError(429, 'TOO_MANY_EVENTS', 'You have too many active events. Complete or cancel some first.');
  }

  const event = await prisma.event.create({
    data: { ...input, organizationId: scope.organizationId, createdById: auth.userId },
  });
  void audit('event.created', context, { userId: auth.userId, metadata: { eventId: event.id } });
  return { event: { ...eventView(event), stats: await eventStats(prisma, event) } };
}

export interface ListEventsQuery {
  status?: 'active' | 'cancelled' | 'completed' | undefined;
  search?: string | undefined;
  page: number;
}

export async function listEvents(scope: MembershipScope, query: ListEventsQuery) {
  const filters: Prisma.EventWhereInput[] = [await reachableEvents(scope)];
  if (query.status) filters.push({ status: query.status });
  if (query.search) filters.push({ OR: [{ title: { contains: query.search, mode: 'insensitive' as const } }, { venue: { contains: query.search, mode: 'insensitive' as const } }] });

  const where = { AND: filters };
  const [total, events] = await Promise.all([
    prisma.event.count({ where }),
    prisma.event.findMany({
      where,
      orderBy: { startsAt: 'desc' },
      skip: (query.page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
    }),
  ]);
  const withStats = await Promise.all(
    events.map(async (event) => ({ ...eventView(event), stats: await eventStats(prisma, event) })),
  );
  return { events: withStats, page: query.page, pageSize: PAGE_SIZE, total };
}

export async function getEvent(scope: MembershipScope, eventId: number) {
  const event = await findEvent(scope, eventId);
  return { event: { ...eventView(event), stats: await eventStats(prisma, event) } };
}

export interface UpdateEventInput extends Partial<EventInput> {
  status?: 'active' | 'cancelled' | 'completed' | undefined;
}

export async function updateEvent(auth: AuthContext, scope: MembershipScope, eventId: number, input: UpdateEventInput, context: RequestContext) {
  const event = await findEvent(scope, eventId);

  if (input.capacity !== undefined) {
    const { invitedPeople } = await eventStats(prisma, event);
    if (input.capacity < invitedPeople) {
      throw conflict('CAPACITY_BELOW_INVITED', `${invitedPeople} people are already invited, so the capacity cannot be lower than that.`);
    }
  }

  await prisma.event.update({
    where: { id: event.id },
    data: {
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.type !== undefined ? { type: input.type } : {}),
      ...(input.startsAt !== undefined ? { startsAt: input.startsAt } : {}),
      ...(input.venue !== undefined ? { venue: input.venue } : {}),
      ...(input.capacity !== undefined ? { capacity: input.capacity } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
    },
  });
  void audit('event.updated', context, { userId: auth.userId, metadata: { eventId, fields: Object.keys(input) } });
  return getEvent(scope, eventId);
}

// ---------------------------------------------------------------------------
// Invitations
// ---------------------------------------------------------------------------

const invitationInclude = {
  event: { select: { id: true, title: true, startsAt: true, venue: true, status: true } },
  checkedInBy: { select: { id: true, fullName: true } },
} as const;

type InvitationRow = Prisma.InvitationGetPayload<{ include: typeof invitationInclude }>;

function invitationView(invitation: InvitationRow) {
  return {
    id: invitation.id,
    code: invitation.code,
    /** What to encode in the QR image: the code plus a signature the door checks. */
    qrData: signQr('i', invitation.organizationId, invitation.code),
    guestName: invitation.guestName,
    phone: invitation.phone,
    email: invitation.email,
    /** Extra people this guest may bring. */
    guestsAllowed: invitation.guestsAllowed,
    tableAssignment: invitation.tableAssignment,
    category: invitation.category,
    notes: invitation.notes,
    status: invitation.status,
    checkedInAt: invitation.checkedInAt,
    checkedInBy: invitation.checkedInBy,
    event: invitation.event,
    createdAt: invitation.createdAt,
  };
}

export interface InvitationInput {
  guestName: string;
  phone?: string | undefined;
  email?: string | undefined;
  guestsAllowed: number;
  tableAssignment?: string | undefined;
  category: 'regular' | 'vip' | 'vvip' | 'vendor' | 'staff';
  notes?: string | undefined;
}

export async function createInvitation(auth: AuthContext, scope: MembershipScope, eventId: number, input: InvitationInput, context: RequestContext) {
  const event = await findEvent(scope, eventId);
  if (event.status !== 'active') {
    throw conflict('EVENT_NOT_ACTIVE', `This event is ${event.status}, so no more guests can be invited.`);
  }

  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const invitation = await prisma.$transaction(async (tx) => {
        // Checked and saved together so the guest list cannot outgrow the venue.
        const { spacesLeft } = await eventStats(tx, event);
        const needed = 1 + input.guestsAllowed;
        if (needed > spacesLeft) {
          throw conflict('EVENT_FULL', `Only ${spacesLeft} space(s) left at this event; this invitation needs ${needed}.`);
        }
        return tx.invitation.create({
          data: {
            organizationId: scope.organizationId,
            eventId: event.id,
            code: generateCode(6),
            guestName: input.guestName,
            phone: input.phone ?? null,
            email: input.email ?? null,
            guestsAllowed: input.guestsAllowed,
            tableAssignment: input.tableAssignment ?? null,
            category: input.category,
            notes: input.notes ?? null,
            createdById: auth.userId,
          },
          include: invitationInclude,
        });
      });
      void audit('invitation.created', context, { userId: auth.userId, metadata: { invitationId: invitation.id, eventId } });
      return { invitation: invitationView(invitation) };
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
  }
  throw new AppError(503, 'CODE_GENERATION_FAILED', 'Could not generate a code. Please try again.');
}

export interface ListInvitationsQuery {
  status?: 'invited' | 'checked_in' | 'cancelled' | undefined;
  category?: InvitationInput['category'] | undefined;
  search?: string | undefined;
  page: number;
}

/** The guest list. Security use it for "expected" (invited) and "admitted" (checked_in). */
export async function listInvitations(scope: MembershipScope, eventId: number, query: ListInvitationsQuery) {
  const event = await findEvent(scope, eventId);
  const where: Prisma.InvitationWhereInput = {
    eventId: event.id,
    ...(query.status ? { status: query.status } : {}),
    ...(query.category ? { category: query.category } : {}),
    ...(query.search
      ? {
          OR: [
            { guestName: { contains: query.search, mode: 'insensitive' as const } },
            { phone: { contains: query.search, mode: 'insensitive' as const } },
            { tableAssignment: { contains: query.search, mode: 'insensitive' as const } },
            { code: { contains: normalizeCode(query.search) || query.search, mode: 'insensitive' as const } },
          ],
        }
      : {}),
  };
  const [total, invitations] = await Promise.all([
    prisma.invitation.count({ where }),
    prisma.invitation.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (query.page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: invitationInclude,
    }),
  ]);
  return { invitations: invitations.map(invitationView), page: query.page, pageSize: PAGE_SIZE, total };
}

/** An invitation the caller may reach: one of an event they can reach. */
async function findInvitation(scope: MembershipScope, invitationId: number) {
  const invitation = await prisma.invitation.findFirst({
    where: { id: invitationId, organizationId: scope.organizationId, event: await reachableEvents(scope) },
    include: invitationInclude,
  });
  if (!invitation) throw notFound('INVITATION_NOT_FOUND', 'That invitation was not found.');
  return invitation;
}

export async function getInvitation(scope: MembershipScope, invitationId: number) {
  return { invitation: invitationView(await findInvitation(scope, invitationId)) };
}

/** Null clears an optional field. */
export interface UpdateInvitationInput {
  guestName?: string | undefined;
  phone?: string | null | undefined;
  email?: string | null | undefined;
  guestsAllowed?: number | undefined;
  tableAssignment?: string | null | undefined;
  category?: InvitationInput['category'] | undefined;
  notes?: string | null | undefined;
}

export async function updateInvitation(auth: AuthContext, scope: MembershipScope, invitationId: number, input: UpdateInvitationInput, context: RequestContext) {
  const invitation = await findInvitation(scope, invitationId);
  if (invitation.status === 'cancelled') throw conflict('INVITATION_CANCELLED', 'A cancelled invitation cannot be changed.');

  await prisma.$transaction(async (tx) => {
    if (input.guestsAllowed !== undefined && input.guestsAllowed > invitation.guestsAllowed) {
      const event = await tx.event.findUniqueOrThrow({ where: { id: invitation.eventId } });
      const { spacesLeft } = await eventStats(tx, event);
      const extra = input.guestsAllowed - invitation.guestsAllowed;
      if (extra > spacesLeft) {
        throw conflict('EVENT_FULL', `Only ${spacesLeft} space(s) left at this event.`);
      }
    }
    await tx.invitation.update({
      where: { id: invitation.id },
      data: {
        ...(input.guestName !== undefined ? { guestName: input.guestName } : {}),
        ...(input.phone !== undefined ? { phone: input.phone } : {}),
        ...(input.email !== undefined ? { email: input.email } : {}),
        ...(input.guestsAllowed !== undefined ? { guestsAllowed: input.guestsAllowed } : {}),
        ...(input.tableAssignment !== undefined ? { tableAssignment: input.tableAssignment } : {}),
        ...(input.category !== undefined ? { category: input.category } : {}),
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
      },
    });
  });
  void audit('invitation.updated', context, { userId: auth.userId, metadata: { invitationId, fields: Object.keys(input) } });
  return getInvitation(scope, invitationId);
}

/** Withdraws an invitation that has not been used. Its code stops working. */
export async function cancelInvitation(auth: AuthContext, scope: MembershipScope, invitationId: number, context: RequestContext) {
  await findInvitation(scope, invitationId);
  const { count } = await prisma.invitation.updateMany({
    where: { id: invitationId, status: 'invited' },
    data: { status: 'cancelled' },
  });
  if (count === 0) throw conflict('INVITATION_NOT_OPEN', 'Only an invitation that has not been used can be cancelled.');

  void audit('invitation.cancelled', context, { userId: auth.userId, metadata: { invitationId } });
  return getInvitation(scope, invitationId);
}

// ---------------------------------------------------------------------------
// The door
// ---------------------------------------------------------------------------

type DoorVerdict = 'valid' | 'already_checked_in' | 'cancelled' | 'event_not_active' | 'wrong_event' | 'invalid';

const DOOR_MESSAGE: Record<DoorVerdict, string> = {
  valid: 'This invitation is valid.',
  already_checked_in: 'This invitation has already been checked in.',
  cancelled: 'This invitation was cancelled.',
  event_not_active: 'This event is not active.',
  wrong_event: 'This invitation is for a different event.',
  invalid: 'This code was not found.',
};

async function logDoor(
  organizationId: number,
  officerId: number,
  entry: { eventId: number; invitationId: number | null; code: string; action: 'check_in' | 'undo'; result: 'success' | 'denied'; reason?: string },
): Promise<void> {
  await prisma.eventGateLog.create({
    data: {
      organizationId,
      officerId,
      eventId: entry.eventId,
      invitationId: entry.invitationId,
      code: entry.code.slice(0, 12),
      action: entry.action,
      result: entry.result,
      reason: entry.reason ?? null,
    },
  });
}

/**
 * The event a door action is for. Security always work their assigned event
 * (whatever the request says); the organiser must name one of theirs.
 */
async function doorEvent(scope: MembershipScope, requestedEventId: number | undefined) {
  if (scope.role === 'event_security') {
    const eventId = await assignedEventId(scope);
    if (!eventId) throw forbidden('NO_EVENT_ASSIGNED', 'You are not assigned to an event. Contact the organiser.');
    return findEvent(scope, eventId);
  }
  if (requestedEventId === undefined) throw badRequest('EVENT_REQUIRED', 'Choose the event you are checking guests into.');
  return findEvent(scope, requestedEventId);
}

function doorVerdict(invitation: { status: string; eventId: number }, event: { id: number; status: string }): DoorVerdict {
  if (invitation.eventId !== event.id) return 'wrong_event';
  if (event.status !== 'active') return 'event_not_active';
  if (invitation.status === 'cancelled') return 'cancelled';
  if (invitation.status === 'checked_in') return 'already_checked_in';
  return 'valid';
}

/**
 * Step one at the door: scan or type a code and see whose it is and whether
 * it may be used. Nothing is checked in yet. A code that cannot be used is
 * recorded as a refused attempt.
 */
export async function lookupCode(auth: AuthContext, scope: MembershipScope, rawCode: string, requestedEventId: number | undefined) {
  const event = await doorEvent(scope, requestedEventId);
  // A scanned QR must carry our signature; a typed code is looked up as it is.
  const scan = readScan(rawCode, scope.organizationId, ['i']);
  const code = scan.code;

  const invitation = code
    ? await prisma.invitation.findUnique({
        where: { organizationId_code: { organizationId: scope.organizationId, code } },
        include: invitationInclude,
      })
    : null;

  const verdict: DoorVerdict = invitation ? doorVerdict(invitation, event) : 'invalid';
  if (verdict !== 'valid') {
    await logDoor(scope.organizationId, auth.userId, {
      eventId: event.id,
      invitationId: invitation?.id ?? null,
      code: scan.shown,
      action: 'check_in',
      result: 'denied',
      reason: scan.reason ?? verdict,
    });
  }

  return {
    verdict,
    canCheckIn: verdict === 'valid',
    message: scan.rejected ? 'This QR code is not a genuine PassPoint code for this gate.' : DOOR_MESSAGE[verdict],
    event: eventView(event),
    invitation: invitation ? invitationView(invitation) : null,
  };
}

/**
 * Step two: let the guest in. The check and the status change are one
 * database write, so the same invitation can never be used twice, even if
 * two officers scan it at the same moment.
 */
export async function checkInGuest(auth: AuthContext, scope: MembershipScope, invitationId: number, context: RequestContext) {
  const organizationId = scope.organizationId;
  const invitation = await prisma.invitation.findFirst({ where: { id: invitationId, organizationId }, include: invitationInclude });
  if (!invitation) throw notFound('INVITATION_NOT_FOUND', 'That invitation was not found.');

  // Security may only work the door of the event they are assigned to.
  const event = await doorEvent(scope, invitation.eventId);
  const refuse = async (verdict: DoorVerdict): Promise<never> => {
    await logDoor(organizationId, auth.userId, {
      eventId: event.id,
      invitationId: invitation.id,
      code: invitation.code,
      action: 'check_in',
      result: 'denied',
      reason: verdict,
    });
    throw new AppError(409, 'INVITATION_NOT_VALID', DOOR_MESSAGE[verdict], { verdict });
  };

  const verdict = doorVerdict(invitation, event);
  if (verdict !== 'valid') await refuse(verdict);

  const now = new Date();
  const { count } = await prisma.invitation.updateMany({
    where: { id: invitation.id, status: 'invited', event: { status: 'active' } },
    data: { status: 'checked_in', checkedInAt: now, checkedInById: auth.userId },
  });
  if (count === 0) await refuse('already_checked_in');

  await logDoor(organizationId, auth.userId, {
    eventId: event.id,
    invitationId: invitation.id,
    code: invitation.code,
    action: 'check_in',
    result: 'success',
  });
  void audit('event_gate.checked_in', context, { userId: auth.userId, metadata: { invitationId, eventId: event.id } });

  const plus = invitation.guestsAllowed > 0 ? ` (+${invitation.guestsAllowed})` : '';
  const fresh = await prisma.invitation.findUniqueOrThrow({ where: { id: invitation.id }, include: invitationInclude });
  return { message: `${invitation.guestName}${plus} has been checked in.`, invitation: invitationView(fresh) };
}

/** The officer turns the guest away. The invitation is left as it was. */
export async function denyGuest(auth: AuthContext, scope: MembershipScope, invitationId: number, reason: string | undefined) {
  const invitation = await findInvitation(scope, invitationId);
  await logDoor(scope.organizationId, auth.userId, {
    eventId: invitation.eventId,
    invitationId: invitation.id,
    code: invitation.code,
    action: 'check_in',
    result: 'denied',
    reason: reason ? `officer: ${reason}`.slice(0, 120) : 'denied by officer',
  });
  return { message: `Entry refused for ${invitation.guestName}.`, invitation: invitationView(invitation) };
}

/** The organiser reverses a check-in made by mistake. */
export async function undoCheckIn(auth: AuthContext, scope: MembershipScope, invitationId: number, context: RequestContext) {
  const invitation = await findInvitation(scope, invitationId);
  const { count } = await prisma.invitation.updateMany({
    where: { id: invitation.id, status: 'checked_in' },
    data: { status: 'invited', checkedInAt: null, checkedInById: null },
  });
  if (count === 0) throw conflict('NOT_CHECKED_IN', 'This guest is not checked in.');

  await logDoor(scope.organizationId, auth.userId, {
    eventId: invitation.eventId,
    invitationId: invitation.id,
    code: invitation.code,
    action: 'undo',
    result: 'success',
  });
  void audit('event_gate.check_in_undone', context, { userId: auth.userId, metadata: { invitationId } });
  return getInvitation(scope, invitationId);
}

// ---------------------------------------------------------------------------
// Door log
// ---------------------------------------------------------------------------

export interface ListLogsQuery {
  result?: 'success' | 'denied' | undefined;
  search?: string | undefined;
  page: number;
}

export async function listDoorLogs(scope: MembershipScope, eventId: number, query: ListLogsQuery) {
  const event = await findEvent(scope, eventId);
  const where: Prisma.EventGateLogWhereInput = {
    eventId: event.id,
    ...(query.result ? { result: query.result } : {}),
    ...(query.search
      ? {
          OR: [
            { code: { contains: normalizeCode(query.search) || query.search, mode: 'insensitive' as const } },
            { invitation: { guestName: { contains: query.search, mode: 'insensitive' as const } } },
            { officer: { fullName: { contains: query.search, mode: 'insensitive' as const } } },
          ],
        }
      : {}),
  };
  const [total, logs] = await Promise.all([
    prisma.eventGateLog.count({ where }),
    prisma.eventGateLog.findMany({
      where,
      orderBy: { id: 'desc' },
      skip: (query.page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: {
        officer: { select: { id: true, fullName: true } },
        invitation: { select: { id: true, guestName: true, guestsAllowed: true, category: true, tableAssignment: true } },
      },
    }),
  ]);
  return {
    logs: logs.map((log) => ({
      id: log.id,
      time: log.createdAt,
      action: log.action,
      result: log.result,
      reason: log.reason,
      code: log.code,
      guest: log.invitation,
      /** Who handled it at the door. */
      officer: log.officer,
    })),
    page: query.page,
    pageSize: PAGE_SIZE,
    total,
  };
}

// ---------------------------------------------------------------------------
// Dashboard numbers
// ---------------------------------------------------------------------------

/** The counters on the organiser's and the door officer's home screens. */
export async function getDashboard(auth: AuthContext, scope: MembershipScope, requestedEventId: number | undefined) {
  const organizationId = scope.organizationId;

  if (scope.role === 'event_security') {
    const membership = await prisma.membership.findUnique({
      where: { id: scope.membershipId },
      select: { assignedGate: true, assignedEvent: true },
    });
    const event = membership?.assignedEvent ?? null;
    const myCheckIns = event
      ? await prisma.eventGateLog.count({ where: { eventId: event.id, officerId: auth.userId, action: 'check_in', result: 'success' } })
      : 0;
    return {
      role: scope.role,
      assignedGate: membership?.assignedGate ?? null,
      myCheckIns,
      event: event ? { ...eventView(event), stats: await eventStats(prisma, event) } : null,
    };
  }

  const now = new Date();
  const [total, active, upcoming, securityTeam, pendingApprovals] = await Promise.all([
    prisma.event.count({ where: { organizationId } }),
    prisma.event.count({ where: { organizationId, status: 'active' } }),
    prisma.event.count({ where: { organizationId, status: 'active', startsAt: { gte: now } } }),
    prisma.membership.count({ where: { organizationId, role: 'event_security', status: 'active' } }),
    prisma.membership.count({ where: { organizationId, status: 'pending' } }),
  ]);

  // The event in focus: the one asked for, else the next one coming up, else the latest.
  const focus = requestedEventId !== undefined
    ? await findEvent(scope, requestedEventId)
    : ((await prisma.event.findFirst({ where: { organizationId, status: 'active', startsAt: { gte: now } }, orderBy: { startsAt: 'asc' } })) ??
      (await prisma.event.findFirst({ where: { organizationId }, orderBy: { startsAt: 'desc' } })));

  return {
    role: scope.role,
    events: { total, active, upcoming },
    securityTeam,
    pendingApprovals,
    event: focus
      ? {
          ...eventView(focus),
          stats: await eventStats(prisma, focus),
          securityAssigned: await prisma.membership.count({
            where: { organizationId, role: 'event_security', status: 'active', eventId: focus.id },
          }),
        }
      : null,
  };
}
