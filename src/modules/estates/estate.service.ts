import { audit, type RequestContext } from '../../lib/audit.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { notifyUsers } from '../../lib/notify.js';
import { isUniqueViolation, prisma } from '../../lib/prisma.js';
import { matches } from '../../lib/search.js';
import { readScan, signQr } from '../../lib/qr.js';
import { assertWindow, generateCode, normalizeCode, startOfLocalDay } from '../../lib/codes.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { AuthContext, MembershipScope } from '../auth/tokens.js';

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

/** Unused codes one person may hold at a time, so codes cannot be mass-produced. */
const MAX_OPEN_PASSES_PER_CREATOR = 100;
/** How long an exit code works after the resident makes it. */
const EXIT_CODE_HOURS = 2;
export const PAGE_SIZE = 20;

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

const passInclude = {
  house: { include: { street: true } },
  createdBy: { select: { id: true, fullName: true } },
  admittedBy: { select: { id: true, fullName: true } },
  hostMembership: { select: { user: { select: { id: true, fullName: true } } } },
} as const;

type PassRow = Prisma.VisitorPassGetPayload<{ include: typeof passInclude }>;

export type PassVerdict = 'valid' | 'not_yet_valid' | 'expired' | 'already_used' | 'revoked' | 'invalid';

/** Where a pass stands right now. This is the single place the time window is judged. */
export function verdictOf(pass: { status: string; validFrom: Date; validTo: Date }, now: Date): PassVerdict {
  if (pass.status === 'revoked') return 'revoked';
  if (pass.status !== 'active') return 'already_used';
  if (now < pass.validFrom) return 'not_yet_valid';
  if (now > pass.validTo) return 'expired';
  return 'valid';
}

const VERDICT_MESSAGE: Record<PassVerdict, string> = {
  valid: 'This code is valid.',
  not_yet_valid: 'This code is not valid yet.',
  expired: 'This code has expired.',
  already_used: 'This code has already been used.',
  revoked: 'This code was revoked.',
  invalid: 'This code was not found.',
};

/** The status shown to people: an unused pass past its window reads as expired. */
function displayStatus(pass: PassRow, now: Date): string {
  if (pass.status === 'active' && now > pass.validTo) return 'expired';
  return pass.status;
}

const ROLE_LABEL: Record<string, string> = { resident: 'Resident', estate_admin: 'Estate Admin' };

/**
 * A pass as the app shows it. The exit code is only shown to the people who
 * can make one (the resident and the admin): the officer at the gate must be
 * shown it by the visitor, never read it off their own screen.
 */
function passView(pass: PassRow, now = new Date(), showExitCode = false) {
  const exitCode = showExitCode && pass.status === 'checked_in' ? pass.exitCode : null;
  return {
    id: pass.id,
    code: pass.code,
    /** What to encode in the QR image: the code plus a signature the gate checks. */
    qrData: signQr('v', pass.organizationId, pass.code),
    visitorName: pass.visitorName,
    phone: pass.phone,
    purpose: pass.purpose,
    status: displayStatus(pass, now),
    validFrom: pass.validFrom,
    validTo: pass.validTo,
    house: {
      id: pass.house.id,
      number: pass.house.number,
      street: { id: pass.house.street.id, name: pass.house.street.name },
    },
    /** The resident being visited, when a resident issued the code. */
    host: pass.hostMembership ? pass.hostMembership.user : null,
    createdBy: {
      id: pass.createdBy.id,
      fullName: pass.createdBy.fullName,
      role: pass.createdByRole,
      roleLabel: ROLE_LABEL[pass.createdByRole] ?? pass.createdByRole,
    },
    admittedBy: pass.admittedBy,
    checkedInAt: pass.checkedInAt,
    checkedOutAt: pass.checkedOutAt,
    /** While the visitor is inside: the code they show at the gate to leave. */
    exitCode,
    exitQrData: exitCode ? signQr('x', pass.organizationId, exitCode) : null,
    exitCodeValidTo: exitCode ? pass.exitCodeValidTo : null,
    createdAt: pass.createdAt,
  };
}

/** Whether the caller makes exit codes and may see them (not the officer at the gate). */
const showsExitCodes = (scope: MembershipScope) => scope.role !== 'estate_security';

// ---------------------------------------------------------------------------
// Who can see what
// ---------------------------------------------------------------------------

/**
 * The passes a caller may see. Admin and security see the whole estate;
 * a resident sees the codes they issued, plus codes the admin issued for
 * the house they live in. Always limited to the estate in the token.
 */
async function visiblePasses(scope: MembershipScope): Promise<Prisma.VisitorPassWhereInput> {
  const organizationId = scope.organizationId;
  if (scope.role !== 'resident') return { organizationId };

  const membership = await prisma.membership.findUnique({
    where: { id: scope.membershipId },
    select: { houseId: true },
  });
  return {
    organizationId,
    OR: [
      { hostMembershipId: scope.membershipId },
      ...(membership?.houseId ? [{ houseId: membership.houseId, createdByRole: 'estate_admin' as const }] : []),
    ],
  };
}

// ---------------------------------------------------------------------------
// Visitor codes
// ---------------------------------------------------------------------------

export interface CreatePassInput {
  visitorName: string;
  phone?: string | undefined;
  purpose: 'personal' | 'delivery' | 'maintenance' | 'event_guest' | 'other';
  validFrom: Date;
  validTo: Date;
  /** Estate admin only: the house being visited. */
  houseId?: number | undefined;
}

export async function createPass(
  auth: AuthContext,
  scope: MembershipScope,
  input: CreatePassInput,
  context: RequestContext,
) {
  const now = new Date();
  await assertWindow(input.validFrom, input.validTo, now);
  const organizationId = scope.organizationId;

  let houseId: number;
  let hostMembershipId: number | null = null;

  if (scope.role === 'resident') {
    // A resident's code is always for the house they are registered to.
    const membership = await prisma.membership.findUnique({
      where: { id: scope.membershipId },
      select: { houseId: true },
    });
    if (!membership?.houseId) {
      throw forbidden('NO_HOUSE_ASSIGNED', 'Your account has no house assigned. Contact your estate admin.');
    }
    houseId = membership.houseId;
    hostMembershipId = scope.membershipId;
  } else {
    const house = await prisma.house.findFirst({
      where: { id: input.houseId ?? 0, organizationId },
      select: { id: true },
    });
    if (!house) throw badRequest('HOUSE_NOT_IN_ESTATE', 'That house does not belong to your estate.');
    houseId = house.id;
  }

  const open = await prisma.visitorPass.count({
    where: { organizationId, createdById: auth.userId, status: 'active', validTo: { gte: now } },
  });
  if (open >= MAX_OPEN_PASSES_PER_CREATOR) {
    throw new AppError(429, 'TOO_MANY_OPEN_PASSES', 'You have too many unused codes. Revoke some before creating more.');
  }

  // The database enforces one code per estate; on the rare clash, draw again.
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const pass = await prisma.visitorPass.create({
        data: {
          organizationId,
          code: await newEstateCode(organizationId),
          visitorName: input.visitorName,
          phone: input.phone ?? null,
          purpose: input.purpose,
          houseId,
          hostMembershipId,
          createdById: auth.userId,
          createdByRole: scope.role,
          validFrom: input.validFrom,
          validTo: input.validTo,
        },
        include: passInclude,
      });
      void audit('pass.created', context, { userId: auth.userId, metadata: { passId: pass.id, organizationId } });
      return { pass: passView(pass, now) };
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
  }
  throw new AppError(503, 'CODE_GENERATION_FAILED', 'Could not generate a code. Please try again.');
}

/**
 * A new entry or exit code. Both are typed at the same gate and have the same
 * number of digits, so the code must not already be either kind of code in
 * this estate, or the gate could not tell them apart.
 */
async function newEstateCode(organizationId: number): Promise<string> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const code = generateCode();
    const taken = await prisma.visitorPass.findFirst({
      where: { organizationId, OR: [{ code }, { exitCode: code }] },
      select: { id: true },
    });
    if (!taken) return code;
  }
  return generateCode();
}

/**
 * The resident (or the admin) lets a visitor who is inside leave: a new exit
 * code, valid for a short time and only once. Making another one replaces it.
 */
export async function createExitCode(auth: AuthContext, scope: MembershipScope, passId: number, context: RequestContext) {
  const existing = await prisma.visitorPass.findFirst({
    where: { AND: [{ id: passId }, await visiblePasses(scope)] },
    select: { id: true, organizationId: true },
  });
  if (!existing) throw notFound('PASS_NOT_FOUND', 'That visitor code was not found.');

  for (let attempt = 0; attempt < 6; attempt++) {
    const now = new Date();
    try {
      // Only for a visitor who is inside right now; the check is part of the write.
      const { count } = await prisma.visitorPass.updateMany({
        where: { id: passId, status: 'checked_in' },
        data: {
          exitCode: await newEstateCode(existing.organizationId),
          exitCodeValidTo: new Date(now.getTime() + EXIT_CODE_HOURS * 60 * 60 * 1000),
        },
      });
      if (count === 0) throw conflict('VISITOR_NOT_INSIDE', 'An exit code can only be made while the visitor is inside the estate.');
      void audit('pass.exit_code_created', context, { userId: auth.userId, metadata: { passId } });
      return getPass(scope, passId);
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
  }
  throw new AppError(503, 'CODE_GENERATION_FAILED', 'Could not generate a code. Please try again.');
}

export interface ListPassesQuery {
  status?: 'active' | 'expired' | 'checked_in' | 'checked_out' | 'revoked' | undefined;
  search?: string | undefined;
  page: number;
}

export async function listPasses(scope: MembershipScope, query: ListPassesQuery) {
  const now = new Date();
  const filters: Prisma.VisitorPassWhereInput[] = [await visiblePasses(scope)];

  if (query.status === 'active') filters.push({ status: 'active', validTo: { gte: now } });
  else if (query.status === 'expired') filters.push({ status: 'active', validTo: { lt: now } });
  else if (query.status) filters.push({ status: query.status });

  if (query.search) {
    filters.push({
      OR: [{ visitorName: matches(query.search) }, { code: matches(normalizeCode(query.search) || query.search) }],
    });
  }

  const where = { AND: filters };
  const [total, passes] = await Promise.all([
    prisma.visitorPass.count({ where }),
    prisma.visitorPass.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (query.page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: passInclude,
    }),
  ]);
  return { passes: passes.map((pass) => passView(pass, now, showsExitCodes(scope))), page: query.page, pageSize: PAGE_SIZE, total };
}

export async function getPass(scope: MembershipScope, passId: number) {
  const pass = await prisma.visitorPass.findFirst({
    where: { AND: [{ id: passId }, await visiblePasses(scope)] },
    include: passInclude,
  });
  if (!pass) throw notFound('PASS_NOT_FOUND', 'That visitor code was not found.');
  return { pass: passView(pass, new Date(), showsExitCodes(scope)) };
}

/** Cancels an unused code. Residents may cancel their own; the admin any in the estate. */
export async function revokePass(auth: AuthContext, scope: MembershipScope, passId: number, context: RequestContext) {
  const mine: Prisma.VisitorPassWhereInput =
    scope.role === 'resident'
      ? { organizationId: scope.organizationId, hostMembershipId: scope.membershipId }
      : { organizationId: scope.organizationId };

  const existing = await prisma.visitorPass.findFirst({ where: { id: passId, ...mine }, select: { id: true } });
  if (!existing) throw notFound('PASS_NOT_FOUND', 'That visitor code was not found.');

  // Only an unused code can be revoked; the status check is part of the write.
  const { count } = await prisma.visitorPass.updateMany({
    where: { id: passId, status: 'active' },
    data: { status: 'revoked', revokedAt: new Date() },
  });
  if (count === 0) throw conflict('PASS_NOT_ACTIVE', 'Only an unused code can be revoked.');

  void audit('pass.revoked', context, { userId: auth.userId, metadata: { passId } });
  return getPass(scope, passId);
}

/**
 * Who should hear about a visitor: the resident who issued the code, or,
 * for a code the admin issued, the residents of the house being visited.
 */
async function passAudience(pass: PassRow): Promise<number[]> {
  if (pass.hostMembership) return [pass.hostMembership.user.id];
  const residents = await prisma.membership.findMany({
    where: { houseId: pass.houseId, role: 'resident', status: 'active' },
    select: { userId: true },
  });
  return residents.map((resident) => resident.userId);
}

// ---------------------------------------------------------------------------
// Gate (security officers)
// ---------------------------------------------------------------------------

async function logGate(
  organizationId: number,
  officerId: number,
  entry: { passId: number | null; code: string; action: 'entry' | 'exit'; result: 'success' | 'denied'; reason?: string },
): Promise<void> {
  await prisma.gateLog.create({
    data: {
      organizationId,
      officerId,
      passId: entry.passId,
      code: entry.code.slice(0, 12),
      action: entry.action,
      result: entry.result,
      reason: entry.reason ?? null,
    },
  });
}

/**
 * Step one at the gate: the officer scans or types a code and sees who it is
 * for and whether it may be used. Nothing is admitted yet. A code that cannot
 * be used is recorded as a refused attempt.
 */
export async function lookupCode(auth: AuthContext, scope: MembershipScope, rawCode: string) {
  // A scanned QR must carry our signature; a typed code is looked up as it is.
  const scan = readScan(rawCode, scope.organizationId, ['v', 'x']);
  const code = scan.code;
  const now = new Date();
  const organizationId = scope.organizationId;
  // Searched only inside the officer's own estate: another estate's code is simply unknown here.
  const pass = code
    ? await prisma.visitorPass.findUnique({ where: { organizationId_code: { organizationId, code } }, include: passInclude })
    : null;

  // Not an entry code: it may be a visitor's exit code.
  if (!pass && code) {
    const leaving = await prisma.visitorPass.findUnique({
      where: { organizationId_exitCode: { organizationId, exitCode: code } },
      include: passInclude,
    });
    if (leaving) return lookupExit(auth, leaving, now);
  }

  const verdict: PassVerdict = pass ? verdictOf(pass, now) : 'invalid';
  if (verdict !== 'valid') {
    await logGate(organizationId, auth.userId, {
      passId: pass?.id ?? null,
      code: scan.shown,
      action: 'entry',
      result: 'denied',
      reason: scan.reason ?? verdict,
    });
  }

  let message = scan.rejected ? 'This QR code is not a genuine Hentory code for this gate.' : VERDICT_MESSAGE[verdict];
  if (pass?.status === 'checked_in') {
    message = 'This visitor is already inside. To leave, they need an exit code from the resident.';
  }

  return {
    kind: 'entry' as const,
    verdict,
    canAdmit: verdict === 'valid',
    canLetOut: false,
    message,
    pass: pass ? passView(pass, now) : null,
  };
}

export type ExitVerdict = 'valid' | 'expired' | 'already_left';

/** Where an exit code stands right now. */
function exitVerdictOf(pass: { status: string; exitCodeValidTo: Date | null }, now: Date): ExitVerdict {
  if (pass.status !== 'checked_in') return 'already_left';
  if (!pass.exitCodeValidTo || now > pass.exitCodeValidTo) return 'expired';
  return 'valid';
}

const EXIT_MESSAGE: Record<ExitVerdict, string> = {
  valid: 'This exit code is valid. The visitor may leave.',
  expired: 'This exit code has expired. Ask the resident for a new one.',
  already_left: 'This visitor has already left.',
};

/** Step one when the code shown is an exit code. Nothing changes yet. */
async function lookupExit(auth: AuthContext, pass: PassRow, now: Date) {
  const verdict = exitVerdictOf(pass, now);
  if (verdict !== 'valid') {
    await logGate(pass.organizationId, auth.userId, {
      passId: pass.id,
      code: pass.exitCode ?? '',
      action: 'exit',
      result: 'denied',
      reason: verdict,
    });
  }
  return {
    kind: 'exit' as const,
    verdict,
    canAdmit: false,
    canLetOut: verdict === 'valid',
    message: EXIT_MESSAGE[verdict],
    pass: passView(pass, now),
  };
}

/**
 * Step two for an exit code: the visitor leaves. The officer sends the exit
 * code they were shown; the check and the status change are one write, so an
 * exit code lets one visitor out once, and only while it is valid.
 */
export async function letOutVisitor(auth: AuthContext, scope: MembershipScope, passId: number, rawCode: string, context: RequestContext) {
  const organizationId = scope.organizationId;
  const now = new Date();
  const exitCode = readScan(rawCode, organizationId, ['x']).code;

  const { count } = exitCode
    ? await prisma.visitorPass.updateMany({
        where: { id: passId, organizationId, status: 'checked_in', exitCode, exitCodeValidTo: { gte: now } },
        data: { status: 'checked_out', checkedOutAt: now },
      })
    : { count: 0 };

  const pass = await prisma.visitorPass.findFirst({ where: { id: passId, organizationId }, include: passInclude });
  if (!pass) throw notFound('PASS_NOT_FOUND', 'That visitor code was not found.');

  if (count === 0) {
    // A code that is not this visitor's current exit code (e.g. the resident
    // made a new one meanwhile) counts as expired.
    const verdict: ExitVerdict = exitCode && pass.exitCode === exitCode ? exitVerdictOf(pass, now) : 'expired';
    await logGate(organizationId, auth.userId, { passId: pass.id, code: exitCode, action: 'exit', result: 'denied', reason: verdict });
    throw new AppError(409, 'EXIT_CODE_NOT_VALID', EXIT_MESSAGE[verdict], { verdict });
  }

  await logGate(organizationId, auth.userId, { passId: pass.id, code: exitCode, action: 'exit', result: 'success', reason: 'exit code' });
  await notifyUsers(await passAudience(pass), {
    type: 'visitor.left',
    title: 'Your visitor has left',
    body: `${pass.visitorName} left through the gate with the exit code you made.`,
    organizationId,
    data: { passId: pass.id },
  });
  void audit('gate.let_out', context, { userId: auth.userId, metadata: { passId } });
  return { message: `${pass.visitorName} has left the estate.`, pass: passView(pass, now) };
}

/**
 * Step two: let the visitor in. The validity check and the status change are
 * one database write, so the same code can never admit two people, even if
 * two officers press the button at the same moment.
 */
export async function admitVisitor(auth: AuthContext, scope: MembershipScope, passId: number, context: RequestContext) {
  const organizationId = scope.organizationId;
  const now = new Date();

  const { count } = await prisma.visitorPass.updateMany({
    where: { id: passId, organizationId, status: 'active', validFrom: { lte: now }, validTo: { gte: now } },
    data: { status: 'checked_in', checkedInAt: now, admittedById: auth.userId },
  });

  const pass = await prisma.visitorPass.findFirst({ where: { id: passId, organizationId }, include: passInclude });
  if (!pass) throw notFound('PASS_NOT_FOUND', 'That visitor code was not found.');

  if (count === 0) {
    const verdict = verdictOf(pass, now);
    await logGate(organizationId, auth.userId, {
      passId: pass.id,
      code: pass.code,
      action: 'entry',
      result: 'denied',
      reason: verdict,
    });
    throw new AppError(409, 'PASS_NOT_VALID', VERDICT_MESSAGE[verdict], { verdict });
  }

  await logGate(organizationId, auth.userId, { passId: pass.id, code: pass.code, action: 'entry', result: 'success' });
  await notifyUsers(await passAudience(pass), {
    type: 'visitor.arrived',
    title: 'Your visitor has arrived',
    body: `${pass.visitorName} was let in at the gate for ${pass.house.street.name}, ${pass.house.number}.`,
    organizationId,
    data: { passId: pass.id },
  });
  void audit('gate.admitted', context, { userId: auth.userId, metadata: { passId } });
  return { message: `${pass.visitorName} has been checked in.`, pass: passView(pass, now) };
}

/** The officer turns the visitor away (for example, the ID does not match). The code is left as it was. */
export async function denyVisitor(auth: AuthContext, scope: MembershipScope, passId: number, reason: string | undefined) {
  const pass = await prisma.visitorPass.findFirst({
    where: { id: passId, organizationId: scope.organizationId },
    include: passInclude,
  });
  if (!pass) throw notFound('PASS_NOT_FOUND', 'That visitor code was not found.');

  await logGate(scope.organizationId, auth.userId, {
    passId: pass.id,
    code: pass.code,
    action: 'entry',
    result: 'denied',
    reason: reason ? `officer: ${reason}`.slice(0, 120) : 'denied by officer',
  });
  await notifyUsers(await passAudience(pass), {
    type: 'visitor.refused',
    title: 'Your visitor was refused entry',
    body: `${pass.visitorName} was turned away at the gate${reason ? `: ${reason}` : '.'}`,
    organizationId: scope.organizationId,
    data: { passId: pass.id },
  });
  return { message: `Entry refused for ${pass.visitorName}.`, pass: passView(pass) };
}

/** The visitor leaves. Only someone currently inside can be checked out. */
/**
 * The officer checks a visitor out without an exit code (for example, the
 * resident cannot be reached). They must say why; the reason goes in the
 * gate log and to the resident.
 */
export async function checkOutVisitor(
  auth: AuthContext,
  scope: MembershipScope,
  passId: number,
  reason: string,
  context: RequestContext,
) {
  const organizationId = scope.organizationId;
  const now = new Date();

  const { count } = await prisma.visitorPass.updateMany({
    where: { id: passId, organizationId, status: 'checked_in' },
    data: { status: 'checked_out', checkedOutAt: now },
  });

  const pass = await prisma.visitorPass.findFirst({ where: { id: passId, organizationId }, include: passInclude });
  if (!pass) throw notFound('PASS_NOT_FOUND', 'That visitor code was not found.');
  if (count === 0) throw conflict('VISITOR_NOT_INSIDE', 'This visitor is not currently inside the estate.');

  await logGate(organizationId, auth.userId, {
    passId: pass.id,
    code: pass.code,
    action: 'exit',
    result: 'success',
    reason: `no exit code: ${reason}`.slice(0, 120),
  });
  await notifyUsers(await passAudience(pass), {
    type: 'visitor.left',
    title: 'Your visitor has left',
    body: `${pass.visitorName} was checked out at the gate without an exit code. Reason: ${reason}`,
    organizationId,
    data: { passId: pass.id },
  });
  void audit('gate.checked_out', context, { userId: auth.userId, metadata: { passId, reason } });
  return { message: `${pass.visitorName} has been checked out.`, pass: passView(pass, now) };
}

// ---------------------------------------------------------------------------
// Gate log
// ---------------------------------------------------------------------------

export interface ListLogsQuery {
  action?: 'entry' | 'exit' | undefined;
  result?: 'success' | 'denied' | undefined;
  search?: string | undefined;
  page: number;
}

/** Every entry, exit and refusal: who issued the code and which officer handled it. */
export async function listGateLogs(scope: MembershipScope, query: ListLogsQuery) {
  const filters: Prisma.GateLogWhereInput[] = [{ organizationId: scope.organizationId }];

  // A resident only sees activity on passes they are allowed to see.
  if (scope.role === 'resident') filters.push({ pass: await visiblePasses(scope) });
  if (query.action) filters.push({ action: query.action });
  if (query.result) filters.push({ result: query.result });
  if (query.search) {
    filters.push({
      OR: [
        { code: matches(normalizeCode(query.search) || query.search) },
        { pass: { visitorName: matches(query.search) } },
        { pass: { createdBy: { fullName: matches(query.search) } } },
        { officer: { fullName: matches(query.search) } },
      ],
    });
  }

  const where = { AND: filters };
  const [total, logs] = await Promise.all([
    prisma.gateLog.count({ where }),
    prisma.gateLog.findMany({
      where,
      orderBy: { id: 'desc' },
      skip: (query.page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: { officer: { select: { id: true, fullName: true } }, pass: { include: passInclude } },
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
      visitorName: log.pass?.visitorName ?? null,
      house: log.pass
        ? { id: log.pass.house.id, number: log.pass.house.number, street: log.pass.house.street.name }
        : null,
      host: log.pass?.hostMembership?.user.fullName ?? null,
      /** Who issued the code. */
      createdBy: log.pass
        ? {
            fullName: log.pass.createdBy.fullName,
            role: log.pass.createdByRole,
            roleLabel: ROLE_LABEL[log.pass.createdByRole] ?? log.pass.createdByRole,
          }
        : null,
      /** The security officer who approved or refused it at the gate. */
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

function startOfToday(): Date {
  return startOfLocalDay();
}

/** The counters on each estate role's home screen. */
export async function getDashboard(scope: MembershipScope) {
  const organizationId = scope.organizationId;
  const now = new Date();
  const today = startOfToday();
  const visible = await visiblePasses(scope);
  const openPass = { status: 'active' as const, validTo: { gte: now } };

  const [activePasses, insideNow, recent] = await Promise.all([
    prisma.visitorPass.count({ where: { AND: [visible, openPass] } }),
    prisma.visitorPass.count({ where: { AND: [visible, { status: 'checked_in' }] } }),
    prisma.visitorPass.findMany({
      where: visible,
      orderBy: { createdAt: 'desc' },
      take: 5,
      include: passInclude,
    }),
  ]);
  const recentPasses = recent.map((pass) => passView(pass, now, showsExitCodes(scope)));

  if (scope.role === 'resident') {
    const totalPasses = await prisma.visitorPass.count({ where: visible });
    return { role: scope.role, activePasses, insideNow, totalPasses, recentPasses };
  }

  const entry = { organizationId, action: 'entry' as const, result: 'success' as const };
  const [entriesToday, entriesTotal, deniedToday] = await Promise.all([
    prisma.gateLog.count({ where: { ...entry, createdAt: { gte: today } } }),
    prisma.gateLog.count({ where: entry }),
    prisma.gateLog.count({ where: { organizationId, result: 'denied', createdAt: { gte: today } } }),
  ]);

  if (scope.role === 'estate_security') {
    return {
      role: scope.role,
      expected: activePasses,
      insideNow,
      admittedToday: entriesToday,
      deniedToday,
    };
  }

  const member = { organizationId, status: 'active' as const };
  const [residents, security, pendingApprovals, pendingChangeRequests, streets, houses, occupiedHouses] =
    await Promise.all([
      prisma.membership.count({ where: { ...member, role: 'resident' } }),
      prisma.membership.count({ where: { ...member, role: 'estate_security' } }),
      prisma.membership.count({ where: { organizationId, status: 'pending' } }),
      prisma.membership.count({ where: { organizationId, requestedHouseId: { not: null } } }),
      prisma.street.count({ where: { organizationId } }),
      prisma.house.count({ where: { organizationId } }),
      prisma.house.count({ where: { organizationId, residents: { some: { status: 'active' } } } }),
    ]);

  return {
    role: scope.role,
    users: residents + security,
    residents,
    security,
    streets,
    houses,
    occupiedHouses,
    entriesToday,
    entriesTotal,
    deniedToday,
    insideNow,
    activePasses,
    pendingApprovals,
    pendingChangeRequests,
    recentPasses,
  };
}
