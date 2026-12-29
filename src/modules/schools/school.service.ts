import { audit, type RequestContext } from '../../lib/audit.js';
import { assertWindow, generateCode, localDate, normalizeCode, startOfLocalDate } from '../../lib/codes.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { notifyMembers, notifyUsers } from '../../lib/notify.js';
import { isUniqueViolation, prisma } from '../../lib/prisma.js';
import { matches } from '../../lib/search.js';
import { readScan, signQr } from '../../lib/qr.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { AuthContext, MembershipScope } from '../auth/tokens.js';

export const PAGE_SIZE = 20;
/** Children one parent account may enrol, so records cannot be mass-produced. */
const MAX_CHILDREN_PER_PARENT = 20;
/** Unused pickup passes one parent may hold at a time. */
const MAX_OPEN_PICKUP_PASSES = 50;

/**
 * A new code for a student card or a pickup pass. Both are typed at the same
 * gate and have the same number of digits, so the code must not belong to
 * either one already, or the gate could not tell them apart.
 */
async function newSchoolCode(organizationId: number): Promise<string> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const code = generateCode();
    const where = { organizationId_code: { organizationId, code } };
    const [student, pass] = await Promise.all([
      prisma.student.findUnique({ where, select: { id: true } }),
      prisma.pickupPass.findUnique({ where, select: { id: true } }),
    ]);
    if (!student && !pass) return code;
  }
  return generateCode();
}

type ReleaseMode = 'authorized_pickup' | 'self_release' | 'school_bus';
type AttendanceStatus = 'present' | 'late' | 'absent';

// ---------------------------------------------------------------------------
// Who can see which students
// ---------------------------------------------------------------------------

/**
 * Admin and security see every student in the school. A teacher sees the
 * approved students of the class they are assigned to. A parent sees only
 * their own children. Always limited to the school in the token.
 */
async function visibleStudents(scope: MembershipScope): Promise<Prisma.StudentWhereInput> {
  const organizationId = scope.organizationId;
  if (scope.role === 'parent') return { organizationId, parentMembershipId: scope.membershipId };
  if (scope.role === 'teacher') {
    const membership = await prisma.membership.findUnique({
      where: { id: scope.membershipId },
      select: { classId: true },
    });
    // A teacher with no class sees no students (-1 matches nothing).
    return { organizationId, status: 'active', classId: membership?.classId ?? -1 };
  }
  return { organizationId };
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

export const studentInclude = (date: string) =>
  ({
    schoolClass: { select: { id: true, name: true } },
    parentMembership: { select: { id: true, user: { select: { id: true, fullName: true, phone: true } } } },
    attendance: { where: { date } },
  }) as const;

export type StudentRow = Prisma.StudentGetPayload<{ include: ReturnType<typeof studentInclude> }>;
type AttendanceRow = StudentRow['attendance'][number];

function dayView(attendance: AttendanceRow | undefined) {
  if (!attendance) return { status: 'not_marked' as const, checkInAt: null, checkOutAt: null, awayAt: null, releaseType: null, onCampus: false };
  return {
    status: attendance.status,
    checkInAt: attendance.checkInAt,
    checkOutAt: attendance.checkOutAt,
    /** Set while the student has stepped out and is expected back today. */
    awayAt: attendance.awayAt,
    releaseType: attendance.releaseType,
    /** At school now: arrived or marked present, not released and not stepped out. */
    onCampus: attendance.status !== 'absent' && attendance.checkOutAt === null && attendance.awayAt === null,
  };
}

export function studentView(student: StudentRow) {
  return {
    id: student.id,
    /** Printed on the student's card; what the gate scans. */
    code: student.code,
    qrData: signQr('s', student.organizationId, student.code),
    fullName: student.fullName,
    status: student.status,
    releaseMode: student.releaseMode,
    /** Fetched with the caller's token; null when there is no photo. */
    photoUrl: student.photoFile ? `/api/school/students/${student.id}/photo?v=${student.photoFile.slice(0, 8)}` : null,
    class: student.schoolClass,
    parent: student.parentMembership
      ? {
          membershipId: student.parentMembership.id,
          fullName: student.parentMembership.user.fullName,
          phone: student.parentMembership.user.phone,
        }
      : null,
    today: dayView(student.attendance[0]),
    createdAt: student.createdAt,
  };
}

export const pickupInclude = {
  student: { select: { id: true, fullName: true, code: true, schoolClass: { select: { id: true, name: true } } } },
  parentMembership: { select: { user: { select: { id: true, fullName: true, phone: true } } } },
  releasedBy: { select: { id: true, fullName: true } },
} as const;

export type PickupRow = Prisma.PickupPassGetPayload<{ include: typeof pickupInclude }>;

export function pickupView(pass: PickupRow, now = new Date()) {
  return {
    id: pass.id,
    code: pass.code,
    qrData: signQr('p', pass.organizationId, pass.code),
    // An unused pass past its window reads as expired.
    status: pass.status === 'active' && now > pass.validTo ? 'expired' : pass.status,
    student: {
      id: pass.student.id,
      fullName: pass.student.fullName,
      class: pass.student.schoolClass,
    },
    parent: pass.parentMembership?.user ?? null,
    collectorName: pass.collectorName,
    collectorPhone: pass.collectorPhone,
    relationship: pass.relationship,
    notes: pass.notes,
    validFrom: pass.validFrom,
    validTo: pass.validTo,
    usedAt: pass.usedAt,
    releasedBy: pass.releasedBy,
    createdAt: pass.createdAt,
  };
}

// ---------------------------------------------------------------------------
// Students
// ---------------------------------------------------------------------------

async function classInSchool(organizationId: number, classId: number) {
  const schoolClass = await prisma.schoolClass.findFirst({ where: { id: classId, organizationId }, select: { id: true } });
  if (!schoolClass) throw badRequest('CLASS_NOT_IN_SCHOOL', 'That class does not belong to your school.');
  return schoolClass.id;
}

export interface EnrolStudentInput {
  fullName?: string | undefined;
  classId: number;
  releaseMode: ReleaseMode;
  /** School admin only: link the student to a parent's account. */
  parentMembershipId?: number | undefined;
}

/**
 * A parent enrols their child (waits for the school admin), or the school
 * admin adds a student directly (active at once).
 */
export async function enrolStudent(auth: AuthContext, scope: MembershipScope, input: EnrolStudentInput, context: RequestContext) {
  const organizationId = scope.organizationId;
  const classId = await classInSchool(organizationId, input.classId);
  const isAdmin = scope.role === 'school_admin';

  let parentMembershipId: number | null;
  if (isAdmin) {
    parentMembershipId = null;
    if (input.parentMembershipId !== undefined) {
      const parent = await prisma.membership.findFirst({
        where: { id: input.parentMembershipId, organizationId, role: 'parent' },
        select: { id: true },
      });
      if (!parent) throw badRequest('PARENT_NOT_IN_SCHOOL', 'That parent is not registered at your school.');
      parentMembershipId = parent.id;
    }
  } else {
    parentMembershipId = scope.membershipId;
    const children = await prisma.student.count({
      where: { parentMembershipId, status: { in: ['pending', 'active'] } },
    });
    if (children >= MAX_CHILDREN_PER_PARENT) {
      throw new AppError(429, 'TOO_MANY_CHILDREN', 'You have reached the number of children one account can enrol.');
    }
  }

  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const code = await newSchoolCode(organizationId);
      const resolvedName = input.fullName && input.fullName.trim().length > 0 ? input.fullName.trim() : `Student ${code}`;
      const student = await prisma.student.create({
        data: {
          organizationId,
          code,
          fullName: resolvedName,
          classId,
          parentMembershipId,
          releaseMode: input.releaseMode,
          status: isAdmin ? 'active' : 'pending',
          ...(isAdmin ? { reviewedById: auth.userId, reviewedAt: new Date() } : {}),
        },
        include: studentInclude(localDate()),
      });
      if (!isAdmin) {
        await notifyMembers(organizationId, ['school_admin'], {
          type: 'student.pending',
          title: 'New student awaiting approval',
          body: `${student.fullName} was enrolled in ${student.schoolClass.name} and is waiting for your approval.`,
          data: { studentId: student.id },
        });
      }
      void audit('student.enrolled', context, { userId: auth.userId, metadata: { studentId: student.id, organizationId } });
      return { student: studentView(student) };
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
  }
  throw new AppError(503, 'CODE_GENERATION_FAILED', 'Could not generate a student code. Please try again.');
}

export interface ListStudentsQuery {
  status?: 'pending' | 'active' | 'rejected' | 'withdrawn' | undefined;
  classId?: number | undefined;
  search?: string | undefined;
  page: number;
}

export async function listStudents(scope: MembershipScope, query: ListStudentsQuery) {
  const filters: Prisma.StudentWhereInput[] = [await visibleStudents(scope)];
  if (query.status) filters.push({ status: query.status });
  if (query.classId) filters.push({ classId: query.classId });
  if (query.search) {
    filters.push({
      OR: [{ fullName: matches(query.search) }, { code: matches(normalizeCode(query.search) || query.search) }],
    });
  }

  const where = { AND: filters };
  const [total, students] = await Promise.all([
    prisma.student.count({ where }),
    prisma.student.findMany({
      where,
      orderBy: { fullName: 'asc' },
      skip: (query.page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: studentInclude(localDate()),
    }),
  ]);
  return { students: students.map(studentView), page: query.page, pageSize: PAGE_SIZE, total };
}

async function findVisibleStudent(scope: MembershipScope, studentId: number) {
  const student = await prisma.student.findFirst({
    where: { AND: [{ id: studentId }, await visibleStudents(scope)] },
    include: studentInclude(localDate()),
  });
  if (!student) throw notFound('STUDENT_NOT_FOUND', 'That student was not found.');
  return student;
}

export async function getStudent(scope: MembershipScope, studentId: number) {
  return { student: studentView(await findVisibleStudent(scope, studentId)) };
}

export interface UpdateStudentInput {
  fullName?: string | undefined;
  classId?: number | undefined;
  releaseMode?: ReleaseMode | undefined;
}

/** A parent may change how their child leaves school; the admin may also rename or move class. */
export async function updateStudent(auth: AuthContext, scope: MembershipScope, studentId: number, input: UpdateStudentInput, context: RequestContext) {
  await findVisibleStudent(scope, studentId);
  const classId = input.classId !== undefined ? await classInSchool(scope.organizationId, input.classId) : undefined;

  await prisma.student.update({
    where: { id: studentId },
    data: {
      ...(input.fullName !== undefined ? { fullName: input.fullName } : {}),
      ...(classId !== undefined ? { classId } : {}),
      ...(input.releaseMode !== undefined ? { releaseMode: input.releaseMode } : {}),
    },
  });
  void audit('student.updated', context, { userId: auth.userId, metadata: { studentId, fields: Object.keys(input) } });
  return getStudent(scope, studentId);
}

/** School admin approves, rejects or withdraws a student. */
export async function reviewStudent(auth: AuthContext, scope: MembershipScope, studentId: number, status: 'active' | 'rejected' | 'withdrawn', context: RequestContext) {
  const { count } = await prisma.student.updateMany({
    where: { id: studentId, organizationId: scope.organizationId },
    data: { status, reviewedById: auth.userId, reviewedAt: new Date() },
  });
  if (count === 0) throw notFound('STUDENT_NOT_FOUND', 'That student was not found.');

  if (status !== 'active') {
    // A child who is no longer enrolled cannot be collected on an old pass.
    await prisma.pickupPass.updateMany({
      where: { studentId, status: 'active' },
      data: { status: 'revoked', revokedAt: new Date() },
    });
    await prisma.biometricTemplate.updateMany({
      where: { organizationId: scope.organizationId, studentId, status: 'active' },
      data: { status: 'revoked', revokedAt: new Date() },
    });
  }
  const reviewed = await prisma.student.findUnique({ where: { id: studentId }, select: { fullName: true } });
  await notifyUsers(await parentOf(studentId), {
    type: `student.${status === 'active' ? 'approved' : status}`,
    title: status === 'active' ? 'Your child was approved' : `Your child's enrolment was ${status}`,
    body:
      status === 'active'
        ? `${reviewed?.fullName ?? 'Your child'} is now enrolled. You can create pickup passes.`
        : `The school marked ${reviewed?.fullName ?? 'your child'} as ${status}.`,
    organizationId: scope.organizationId,
    data: { studentId },
  });
  void audit('student.reviewed', context, { userId: auth.userId, metadata: { studentId, status } });
  return getStudent(scope, studentId);
}

// ---------------------------------------------------------------------------
// Attendance
// ---------------------------------------------------------------------------

export interface AttendanceRecord {
  studentId: number;
  status: AttendanceStatus;
}

/** A teacher marks their class (the admin may mark anyone) for today. */
export async function markAttendance(auth: AuthContext, scope: MembershipScope, records: AttendanceRecord[], context: RequestContext) {
  const date = localDate();
  const studentIds = [...new Set(records.map((record) => record.studentId))];

  // Every student named must be one this caller is allowed to mark.
  const allowed = await prisma.student.findMany({
    where: { AND: [{ id: { in: studentIds }, status: 'active' }, await visibleStudents(scope)] },
    select: { id: true },
  });
  if (allowed.length !== studentIds.length) {
    throw forbidden('STUDENT_NOT_IN_YOUR_CLASS', 'One or more of these students is not in your class.');
  }

  // The last entry for a student wins if the list repeats one.
  const statusOf = new Map(records.map((record) => [record.studentId, record.status]));
  await prisma.$transaction(
    [...statusOf].map(([studentId, status]) =>
      prisma.attendance.upsert({
        where: { studentId_date: { studentId, date } },
        create: { organizationId: scope.organizationId, studentId, date, status, markedById: auth.userId },
        update: { status, markedById: auth.userId },
      }),
    ),
  );

  void audit('attendance.marked', context, { userId: auth.userId, metadata: { date, count: statusOf.size } });
  return { date, marked: statusOf.size };
}

/** The class list for a day with each student's status. */
export async function getRoster(scope: MembershipScope, classId: number | undefined, date: string) {
  let targetClassId = classId;
  if (scope.role === 'teacher') {
    const membership = await prisma.membership.findUnique({ where: { id: scope.membershipId }, select: { classId: true } });
    if (!membership?.classId) throw forbidden('NO_CLASS_ASSIGNED', 'You have no class assigned. Contact your school admin.');
    if (classId !== undefined && classId !== membership.classId) {
      throw forbidden('NOT_YOUR_CLASS', 'You can only view the class you are assigned to.');
    }
    targetClassId = membership.classId;
  }
  if (targetClassId === undefined) throw badRequest('CLASS_REQUIRED', 'Choose a class.');

  const schoolClass = await prisma.schoolClass.findFirst({
    where: { id: targetClassId, organizationId: scope.organizationId },
    select: { id: true, name: true },
  });
  if (!schoolClass) throw notFound('CLASS_NOT_FOUND', 'That class was not found in your school.');

  const students = await prisma.student.findMany({
    where: { organizationId: scope.organizationId, classId: schoolClass.id, status: 'active' },
    orderBy: { fullName: 'asc' },
    include: studentInclude(date),
  });

  const roster = students.map((student) => ({
    studentId: student.id,
    fullName: student.fullName,
    code: student.code,
    releaseMode: student.releaseMode,
    ...dayView(student.attendance[0]),
  }));
  const count = (status: string) => roster.filter((row) => row.status === status).length;

  return {
    class: schoolClass,
    date,
    summary: {
      students: roster.length,
      present: count('present'),
      late: count('late'),
      absent: count('absent'),
      notMarked: count('not_marked'),
    },
    roster,
  };
}

/** One student's attendance between two dates (default: the last 30 days). */
export async function getStudentAttendance(scope: MembershipScope, studentId: number, from: string | undefined, to: string | undefined) {
  const student = await findVisibleStudent(scope, studentId);
  const end = to ?? localDate();
  const start = from ?? localDate(new Date(Date.now() - 30 * 24 * 60 * 60 * 1000));
  if (start > end) throw badRequest('INVALID_DATE_RANGE', 'The start date must not be after the end date.');

  const records = await prisma.attendance.findMany({
    where: { studentId, date: { gte: start, lte: end } },
    orderBy: { date: 'desc' },
    take: 400,
  });
  const count = (status: string) => records.filter((record) => record.status === status).length;

  return {
    student: { id: student.id, fullName: student.fullName, class: student.schoolClass },
    from: start,
    to: end,
    summary: { present: count('present'), late: count('late'), absent: count('absent') },
    records: records.map((record) => ({
      date: record.date,
      status: record.status,
      checkInAt: record.checkInAt,
      checkOutAt: record.checkOutAt,
      releaseType: record.releaseType,
    })),
  };
}

// ---------------------------------------------------------------------------
// Pickup passes (parents)
// ---------------------------------------------------------------------------

export interface CreatePickupInput {
  studentId: number;
  collectorName: string;
  collectorPhone: string;
  relationship: string;
  notes?: string | undefined;
  validFrom: Date;
  validTo: Date;
}

/** A parent authorises someone to collect their own child inside a time window. */
export async function createPickupPass(auth: AuthContext, scope: MembershipScope, input: CreatePickupInput, context: RequestContext) {
  const now = new Date();
  await assertWindow(input.validFrom, input.validTo, now);
  const organizationId = scope.organizationId;

  // Only for a child of this parent, and only once the school has approved the child.
  const student = await prisma.student.findFirst({
    where: { id: input.studentId, organizationId, parentMembershipId: scope.membershipId },
    select: { id: true, status: true },
  });
  if (!student) throw notFound('STUDENT_NOT_FOUND', 'That student was not found.');
  if (student.status !== 'active') {
    throw conflict('STUDENT_NOT_ACTIVE', 'A pickup pass can only be created for a child the school has approved.');
  }

  const open = await prisma.pickupPass.count({
    where: { parentMembershipId: scope.membershipId, status: 'active', validTo: { gte: now } },
  });
  if (open >= MAX_OPEN_PICKUP_PASSES) {
    throw new AppError(429, 'TOO_MANY_OPEN_PASSES', 'You have too many unused pickup passes. Revoke some before creating more.');
  }

  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const pass = await prisma.pickupPass.create({
        data: {
          organizationId,
          code: await newSchoolCode(organizationId),
          studentId: student.id,
          parentMembershipId: scope.membershipId,
          createdById: auth.userId,
          collectorName: input.collectorName,
          collectorPhone: input.collectorPhone,
          relationship: input.relationship,
          notes: input.notes ?? null,
          validFrom: input.validFrom,
          validTo: input.validTo,
        },
        include: pickupInclude,
      });
      void audit('pickup_pass.created', context, { userId: auth.userId, metadata: { pickupPassId: pass.id, studentId: student.id } });
      return { pickupPass: pickupView(pass, now) };
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
  }
  throw new AppError(503, 'CODE_GENERATION_FAILED', 'Could not generate a code. Please try again.');
}

/** A parent sees their own passes; admin and security see the school's. */
function visiblePickupPasses(scope: MembershipScope): Prisma.PickupPassWhereInput {
  return scope.role === 'parent'
    ? { organizationId: scope.organizationId, parentMembershipId: scope.membershipId }
    : { organizationId: scope.organizationId };
}

export interface ListPickupQuery {
  status?: 'active' | 'expired' | 'used' | 'revoked' | undefined;
  studentId?: number | undefined;
  page: number;
}

export async function listPickupPasses(scope: MembershipScope, query: ListPickupQuery) {
  const now = new Date();
  const filters: Prisma.PickupPassWhereInput[] = [visiblePickupPasses(scope)];
  if (query.status === 'active') filters.push({ status: 'active', validTo: { gte: now } });
  else if (query.status === 'expired') filters.push({ status: 'active', validTo: { lt: now } });
  else if (query.status) filters.push({ status: query.status });
  if (query.studentId) filters.push({ studentId: query.studentId });

  const where = { AND: filters };
  const [total, passes] = await Promise.all([
    prisma.pickupPass.count({ where }),
    prisma.pickupPass.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (query.page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: pickupInclude,
    }),
  ]);
  return { pickupPasses: passes.map((pass) => pickupView(pass, now)), page: query.page, pageSize: PAGE_SIZE, total };
}

/** Cancels an unused pass. Parents may cancel their own; the admin any in the school. */
export async function revokePickupPass(auth: AuthContext, scope: MembershipScope, passId: number, context: RequestContext) {
  const existing = await prisma.pickupPass.findFirst({
    where: { AND: [{ id: passId }, visiblePickupPasses(scope)] },
    select: { id: true },
  });
  if (!existing) throw notFound('PICKUP_PASS_NOT_FOUND', 'That pickup pass was not found.');

  const { count } = await prisma.pickupPass.updateMany({
    where: { id: passId, status: 'active' },
    data: { status: 'revoked', revokedAt: new Date() },
  });
  if (count === 0) throw conflict('PASS_NOT_ACTIVE', 'Only an unused pickup pass can be revoked.');
  await prisma.biometricTemplate.updateMany({
    where: { organizationId: scope.organizationId, pickupPassId: passId, status: 'active' },
    data: { status: 'revoked', revokedAt: new Date() },
  });

  void audit('pickup_pass.revoked', context, { userId: auth.userId, metadata: { pickupPassId: passId } });
  const pass = await prisma.pickupPass.findUniqueOrThrow({ where: { id: passId }, include: pickupInclude });
  return { pickupPass: pickupView(pass) };
}

/** The parent to tell about a student, if the student is linked to one. */
async function parentOf(studentId: number): Promise<number[]> {
  const student = await prisma.student.findUnique({
    where: { id: studentId },
    select: { parentMembership: { select: { userId: true } } },
  });
  return student?.parentMembership ? [student.parentMembership.userId] : [];
}

// ---------------------------------------------------------------------------
// School gate (security officers)
// ---------------------------------------------------------------------------

type PickupVerdict = 'valid' | 'not_yet_valid' | 'expired' | 'already_used' | 'revoked';

/** What identified the person at the gate. Recorded on every gate log row. */
export type GateMethod = 'code' | 'face';

function pickupVerdict(pass: { status: string; validFrom: Date; validTo: Date }, now: Date): PickupVerdict {
  if (pass.status === 'revoked') return 'revoked';
  if (pass.status !== 'active') return 'already_used';
  if (now < pass.validFrom) return 'not_yet_valid';
  if (now > pass.validTo) return 'expired';
  return 'valid';
}

export const GATE_MESSAGE: Record<string, string> = {
  valid: 'This code is valid.',
  not_yet_valid: 'This pickup pass is not valid yet.',
  expired: 'This pickup pass has expired.',
  already_used: 'This pickup pass has already been used.',
  revoked: 'This pickup pass was revoked.',
  invalid: 'This code was not found.',
  student_not_active: 'This student is not currently enrolled.',
  student_absent: 'This student was marked absent today.',
  already_released: 'This student has already left school today.',
  pickup_pass_required: 'This student can only leave with an authorised pickup pass.',
  not_checked_in: 'This student has not checked in at the gate today.',
  already_checked_out: 'This student has already checked out and is not on the premises.',
  student_away: 'This student has checked out and has not returned yet.',
};

export async function logGate(
  organizationId: number,
  officerId: number,
  entry: {
    studentId?: number | null;
    pickupPassId?: number | null;
    code: string;
    action: 'arrival' | 'release' | 'check_out' | 'check_in';
    result: 'success' | 'denied';
    reason?: string;
    /** Defaults to "code": every existing caller keeps its old behaviour. */
    method?: GateMethod;
  },
): Promise<void> {
  await prisma.schoolGateLog.create({
    data: {
      organizationId,
      officerId,
      studentId: entry.studentId ?? null,
      pickupPassId: entry.pickupPassId ?? null,
      code: entry.code.slice(0, 12),
      method: entry.method ?? 'code',
      action: entry.action,
      result: entry.result,
      reason: entry.reason ?? null,
    },
  });
}

/** Why a student may not be released for the day right now, or null when they may. */
function releaseBlock(student: StudentRow): 'student_not_active' | 'student_absent' | 'already_released' | 'student_away' | null {
  if (student.status !== 'active') return 'student_not_active';
  const today = student.attendance[0];
  if (today?.checkOutAt) return 'already_released';
  if (today?.awayAt) return 'student_away';
  if (today?.status === 'absent' && !today.checkInAt) return 'student_absent';
  return null;
}

export interface StudentGateResult {
  verdict: string;
  /** First arrival of the day. */
  canCheckIn: boolean;
  /** Step out of the compound for a short while (expected back today). */
  canCheckOut: boolean;
  /** Check back in after a check-out. */
  canReturn: boolean;
  /** Leave for the day. */
  canRelease: boolean;
  /** Which action a denial log belongs to. */
  action: 'arrival' | 'release';
}

/**
 * What the gate may do for this student right now. Changes nothing.
 * Shared by the code lookup and the face identification so both apply exactly
 * the same rules.
 *
 * The day runs: arrive (check in) → on the premises → optionally check out
 * and check back in as often as needed → leave for the day (release).
 */
export function studentGateResult(student: StudentRow): StudentGateResult {
  const today = student.attendance[0];
  const active = student.status === 'active';
  const arrived = !!today && today.status !== 'absent';
  const away = arrived && today.awayAt !== null && today.checkOutAt === null;
  const canCheckIn = active && !today?.checkInAt && !today?.checkOutAt;
  const canCheckOut = active && arrived && !today?.checkOutAt && today?.awayAt === null;
  const canReturn = active && away;
  const block = releaseBlock(student);
  const mayLeaveAlone = student.releaseMode !== 'authorized_pickup';
  const canRelease = active && arrived && block === null && mayLeaveAlone;

  let verdict = 'valid';
  if (!active) verdict = 'student_not_active';
  else if (block === 'already_released') verdict = 'already_released';
  else if (!canCheckIn && !canCheckOut && !canReturn && !canRelease) verdict = mayLeaveAlone ? (block ?? 'valid') : 'pickup_pass_required';

  return { verdict, canCheckIn, canCheckOut, canReturn, canRelease, action: today?.checkInAt ? 'release' : 'arrival' };
}

/**
 * What releasing a child with this pickup pass would do right now. Changes
 * nothing. Shared by the code lookup and the face identification.
 */
export function pickupGateResult(pass: { status: string; validFrom: Date; validTo: Date }, student: StudentRow, now: Date) {
  const verdict = pickupVerdict(pass, now);
  const outcome = verdict !== 'valid' ? verdict : (releaseBlock(student) ?? 'valid');
  return { outcome, canRelease: outcome === 'valid' };
}

/**
 * Step one at the school gate: scan or type a code. It may be a student's
 * card (arriving, or leaving on their own or by bus) or a pickup pass.
 * Nothing changes yet; the reply says what the officer may do next.
 */
export async function lookupCode(auth: AuthContext, scope: MembershipScope, rawCode: string) {
  const organizationId = scope.organizationId;
  // A scanned QR must carry our signature; a typed code is looked up as it is.
  const scan = readScan(rawCode, organizationId, ['s', 'p']);
  const code = scan.code;
  const now = new Date();
  const date = localDate(now);

  const pass = code
    ? await prisma.pickupPass.findUnique({ where: { organizationId_code: { organizationId, code } }, include: pickupInclude })
    : null;

  if (pass) {
    const student = await prisma.student.findUniqueOrThrow({ where: { id: pass.studentId }, include: studentInclude(date) });
    const { outcome, canRelease } = pickupGateResult(pass, student, now);
    if (outcome !== 'valid') {
      await logGate(organizationId, auth.userId, {
        studentId: student.id,
        pickupPassId: pass.id,
        code,
        action: 'release',
        result: 'denied',
        reason: outcome,
      });
    }
    return {
      kind: 'pickup_pass' as const,
      verdict: outcome,
      message: GATE_MESSAGE[outcome],
      canCheckIn: false,
      canCheckOut: false,
      canReturn: false,
      canRelease,
      student: studentView(student),
      pickupPass: pickupView(pass, now),
    };
  }

  const student = code
    ? await prisma.student.findUnique({ where: { organizationId_code: { organizationId, code } }, include: studentInclude(date) })
    : null;

  if (!student) {
    await logGate(organizationId, auth.userId, { code: scan.shown, action: 'arrival', result: 'denied', reason: scan.reason ?? 'invalid' });
    return {
      kind: 'unknown' as const,
      verdict: 'invalid',
      message: scan.rejected ? 'This QR code is not a genuine Hentory code for this gate.' : GATE_MESSAGE['invalid'],
      canCheckIn: false,
      canCheckOut: false,
      canReturn: false,
      canRelease: false,
      student: null,
      pickupPass: null,
    };
  }

  const gate = studentGateResult(student);

  if (gate.verdict !== 'valid') {
    await logGate(organizationId, auth.userId, {
      studentId: student.id,
      code,
      action: gate.action,
      result: 'denied',
      reason: gate.verdict,
    });
  }

  return {
    kind: 'student' as const,
    verdict: gate.verdict,
    message: gate.canReturn ? 'This student checked out earlier. Confirm check in to return.' : GATE_MESSAGE[gate.verdict],
    canCheckIn: gate.canCheckIn,
    canCheckOut: gate.canCheckOut,
    canReturn: gate.canReturn,
    canRelease: gate.canRelease,
    student: studentView(student),
    pickupPass: null,
  };
}

/** The student arrives. One arrival per student per day. */
export async function checkInStudent(auth: AuthContext, scope: MembershipScope, studentId: number, context: RequestContext, method: GateMethod = 'code') {
  const organizationId = scope.organizationId;
  const now = new Date();
  const date = localDate(now);

  const student = await prisma.student.findFirst({ where: { id: studentId, organizationId }, select: { id: true, code: true, status: true, fullName: true } });
  if (!student) throw notFound('STUDENT_NOT_FOUND', 'That student was not found.');
  if (student.status !== 'active') throw conflict('STUDENT_NOT_ACTIVE', GATE_MESSAGE['student_not_active']!);

  // Already at school and stepped out earlier today: this is the return, not a
  // new arrival. Clearing awayAt puts the student back on the premises.
  const today = await prisma.attendance.findUnique({ where: { studentId_date: { studentId, date } } });
  if (today && today.checkOutAt === null && today.awayAt !== null) {
    const { count } = await prisma.attendance.updateMany({ where: { id: today.id, awayAt: { not: null }, checkOutAt: null }, data: { awayAt: null } });
    if (count === 0) {
      await logGate(organizationId, auth.userId, { studentId, code: student.code, action: 'check_in', result: 'denied', reason: 'already_checked_in', method });
      throw conflict('ALREADY_CHECKED_IN', 'This student is already at school.');
    }
    await logGate(organizationId, auth.userId, { studentId, code: student.code, action: 'check_in', result: 'success', method });
    await notifyUsers(await parentOf(studentId), {
      type: 'student.returned',
      title: `${student.fullName} returned to school`,
      body: `${student.fullName} checked in again at the gate.`,
      organizationId,
      data: { studentId },
    });
    void audit('school_gate.returned', context, { userId: auth.userId, metadata: { studentId } });
    return { message: `${student.fullName} has been checked in again.`, ...(await getStudent(scope, studentId)) };
  }

  let checkedIn = false;
  try {
    await prisma.attendance.create({
      data: { organizationId, studentId, date, status: 'present', checkInAt: now, markedById: auth.userId },
    });
    checkedIn = true;
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    // A row already exists for today (a teacher marked the class, or another
    // officer got there first): only fill in the arrival if it is still empty.
    const existing = await prisma.attendance.findUnique({ where: { studentId_date: { studentId, date } } });
    const { count } = await prisma.attendance.updateMany({
      where: { studentId, date, checkInAt: null, checkOutAt: null },
      data: { checkInAt: now, status: existing?.status === 'late' ? 'late' : 'present' },
    });
    checkedIn = count === 1;
  }

  if (!checkedIn) {
    await logGate(organizationId, auth.userId, { studentId, code: student.code, action: 'arrival', result: 'denied', reason: 'already_checked_in', method });
    throw conflict('ALREADY_CHECKED_IN', 'This student has already been checked in today.');
  }

  await logGate(organizationId, auth.userId, { studentId, code: student.code, action: 'arrival', result: 'success', method });
  await notifyUsers(await parentOf(studentId), {
    type: 'student.arrived',
    title: `${student.fullName} arrived at school`,
    body: `${student.fullName} was checked in at the gate.`,
    organizationId,
    data: { studentId },
  });
  void audit('school_gate.checked_in', context, { userId: auth.userId, metadata: { studentId } });
  return { message: `${student.fullName} has been checked in.`, ...(await getStudent(scope, studentId)) };
}

/**
 * The student steps out of the compound for a short while (to buy something,
 * an appointment) and is expected back the same day. Only a student who is at
 * school right now and has not left for the day can check out. Checking back
 * in uses the normal check-in action.
 */
export async function checkOutStudent(auth: AuthContext, scope: MembershipScope, studentId: number, context: RequestContext, method: GateMethod = 'code') {
  const organizationId = scope.organizationId;
  const now = new Date();
  const date = localDate(now);

  const student = await prisma.student.findFirst({ where: { id: studentId, organizationId }, include: studentInclude(date) });
  if (!student) throw notFound('STUDENT_NOT_FOUND', 'That student was not found.');

  const refuse = async (reason: string): Promise<never> => {
    await logGate(organizationId, auth.userId, { studentId, code: student.code, action: 'check_out', result: 'denied', reason, method });
    throw new AppError(409, 'CHECK_OUT_NOT_ALLOWED', GATE_MESSAGE[reason] ?? 'This student cannot check out right now.', { verdict: reason });
  };

  if (student.status !== 'active') await refuse('student_not_active');
  const today = student.attendance[0];
  if (!today || today.status === 'absent') return refuse('not_checked_in');
  if (today.checkOutAt) await refuse('already_released');
  if (today.awayAt) await refuse('already_checked_out');

  const claimed = await prisma.attendance.updateMany({ where: { id: today.id, awayAt: null, checkOutAt: null }, data: { awayAt: now } });
  if (claimed.count === 0) await refuse('already_checked_out');

  await logGate(organizationId, auth.userId, { studentId, code: student.code, action: 'check_out', result: 'success', method });
  await notifyUsers(await parentOf(studentId), {
    type: 'student.checked_out',
    title: `${student.fullName} checked out`,
    body: `${student.fullName} left the school compound. Check in again when they return.`,
    organizationId,
    data: { studentId },
  });
  void audit('school_gate.checked_out', context, { userId: auth.userId, metadata: { studentId } });
  return { message: `${student.fullName} has checked out.`, ...(await getStudent(scope, studentId)) };
}

/**
 * The student leaves: against a pickup pass, or on their own when their
 * release mode allows it. Using the pass and recording the departure happen
 * together, so a pass can never release a child twice and a child can never
 * be released twice in a day.
 */
export async function releaseStudent(auth: AuthContext, scope: MembershipScope, studentId: number, pickupPassId: number | undefined, context: RequestContext, method: GateMethod = 'code') {
  const organizationId = scope.organizationId;
  const now = new Date();
  const date = localDate(now);

  const student = await prisma.student.findFirst({ where: { id: studentId, organizationId }, include: studentInclude(date) });
  if (!student) throw notFound('STUDENT_NOT_FOUND', 'That student was not found.');

  const pass = pickupPassId !== undefined
    ? await prisma.pickupPass.findFirst({ where: { id: pickupPassId, organizationId, studentId } })
    : null;
  if (pickupPassId !== undefined && !pass) {
    throw notFound('PICKUP_PASS_NOT_FOUND', 'That pickup pass was not found for this student.');
  }

  const refuse = async (reason: string): Promise<never> => {
    await logGate(organizationId, auth.userId, {
      studentId,
      pickupPassId: pass?.id ?? null,
      code: pass?.code ?? student.code,
      action: 'release',
      result: 'denied',
      reason,
      method,
    });
    throw new AppError(409, 'RELEASE_NOT_ALLOWED', GATE_MESSAGE[reason] ?? 'This student cannot be released.', { verdict: reason });
  };

  if (!pass && student.releaseMode === 'authorized_pickup') await refuse('pickup_pass_required');
  const block = releaseBlock(student);
  if (block) await refuse(block);
  if (pass) {
    const verdict = pickupVerdict(pass, now);
    if (verdict !== 'valid') await refuse(verdict);
  }

  const releaseType = pass ? 'pickup_pass' : student.releaseMode;
  const failure = await prisma.$transaction(async (tx) => {
    if (pass) {
      // Claimed only if still unused and inside its window at this instant.
      const claimed = await tx.pickupPass.updateMany({
        where: { id: pass.id, status: 'active', validFrom: { lte: now }, validTo: { gte: now } },
        data: { status: 'used', usedAt: now, releasedById: auth.userId },
      });
      if (claimed.count === 0) return 'already_used';
      // A collector template is usable only for this one pickup pass. Revoke
      // it in the same transaction that consumes the pass rather than leaving
      // an apparently active template behind for a later reconciliation job.
      await tx.biometricTemplate.updateMany({
        where: { organizationId, pickupPassId: pass.id, status: 'active' },
        data: { status: 'revoked', revokedAt: now },
      });
    }

    const existing = await tx.attendance.findUnique({ where: { studentId_date: { studentId, date } } });
    if (!existing) {
      await tx.attendance.create({
        data: { organizationId, studentId, date, status: 'present', checkOutAt: now, releaseType, pickupPassId: pass?.id ?? null, markedById: auth.userId },
      });
      return null;
    }
    const released = await tx.attendance.updateMany({
      where: { id: existing.id, checkOutAt: null },
      data: { checkOutAt: now, releaseType, pickupPassId: pass?.id ?? null },
    });
    if (released.count === 0) throw new ReleaseRace();
    return null;
  }).catch((error: unknown) => {
    // Lost a race with another officer: the transaction rolled back, so the pass is untouched.
    if (error instanceof ReleaseRace || isUniqueViolation(error)) return 'already_released';
    throw error;
  });

  if (failure) await refuse(failure);

  await logGate(organizationId, auth.userId, {
    studentId,
    pickupPassId: pass?.id ?? null,
    code: pass?.code ?? student.code,
    action: 'release',
    result: 'success',
    method,
  });
  await notifyUsers(await parentOf(studentId), {
    type: 'student.released',
    title: pass ? `${student.fullName} was picked up` : `${student.fullName} left school`,
    body: pass
      ? `${student.fullName} was released to ${pass.collectorName} (${pass.relationship}).`
      : `${student.fullName} left school (${releaseType === 'school_bus' ? 'school bus' : 'self release'}).`,
    organizationId,
    data: { studentId, ...(pass ? { pickupPassId: pass.id } : {}) },
  });
  void audit('school_gate.released', context, { userId: auth.userId, metadata: { studentId, pickupPassId: pass?.id ?? null, releaseType } });

  const collector = pass ? ` to ${pass.collectorName}` : '';
  return { message: `${student.fullName} has been released${collector}.`, releaseType, ...(await getStudent(scope, studentId)) };
}

class ReleaseRace extends Error {}

/** The officer turns a collector away. The pass is left as it was. */
export async function denyPickup(auth: AuthContext, scope: MembershipScope, passId: number, reason: string | undefined, method: GateMethod = 'code') {
  const pass = await prisma.pickupPass.findFirst({ where: { id: passId, organizationId: scope.organizationId }, include: pickupInclude });
  if (!pass) throw notFound('PICKUP_PASS_NOT_FOUND', 'That pickup pass was not found.');

  await logGate(scope.organizationId, auth.userId, {
    studentId: pass.studentId,
    pickupPassId: pass.id,
    code: pass.code,
    action: 'release',
    result: 'denied',
    reason: reason ? `officer: ${reason}`.slice(0, 120) : 'denied by officer',
    method,
  });
  await notifyUsers(await parentOf(pass.studentId), {
    type: 'pickup.refused',
    title: 'A pickup was refused',
    body: `${pass.collectorName} was not allowed to collect ${pass.student.fullName}${reason ? `: ${reason}` : '.'}`,
    organizationId: scope.organizationId,
    data: { studentId: pass.studentId, pickupPassId: pass.id },
  });
  return { message: `Pickup refused for ${pass.student.fullName}.`, pickupPass: pickupView(pass) };
}

// ---------------------------------------------------------------------------
// Gate log
// ---------------------------------------------------------------------------

export interface ListLogsQuery {
  action?: 'arrival' | 'release' | 'check_out' | 'check_in' | undefined;
  result?: 'success' | 'denied' | undefined;
  date?: string | undefined;
  search?: string | undefined;
  page: number;
}

/** Arrivals, releases and refusals. Parents and teachers see only their own students. */
export async function listGateLogs(scope: MembershipScope, query: ListLogsQuery) {
  const filters: Prisma.SchoolGateLogWhereInput[] = [{ organizationId: scope.organizationId }];
  if (scope.role === 'parent' || scope.role === 'teacher') filters.push({ student: await visibleStudents(scope) });
  if (query.action) filters.push({ action: query.action });
  if (query.result) filters.push({ result: query.result });
  if (query.date) {
    const start = startOfLocalDate(query.date);
    filters.push({ createdAt: { gte: start, lt: new Date(start.getTime() + 24 * 60 * 60 * 1000) } });
  }
  if (query.search) {
    filters.push({
      OR: [
        { code: matches(normalizeCode(query.search) || query.search) },
        { student: { fullName: matches(query.search) } },
        { pickupPass: { collectorName: matches(query.search) } },
        { officer: { fullName: matches(query.search) } },
      ],
    });
  }

  const where = { AND: filters };
  const [total, logs] = await Promise.all([
    prisma.schoolGateLog.count({ where }),
    prisma.schoolGateLog.findMany({
      where,
      orderBy: { id: 'desc' },
      skip: (query.page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: {
        officer: { select: { id: true, fullName: true } },
        student: { select: { id: true, fullName: true, schoolClass: { select: { name: true } } } },
        pickupPass: { select: { id: true, collectorName: true, relationship: true } },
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
      method: log.method,
      student: log.student ? { id: log.student.id, fullName: log.student.fullName, class: log.student.schoolClass.name } : null,
      /** Who collected the child, when it was a pickup pass. */
      collector: log.pickupPass ? { name: log.pickupPass.collectorName, relationship: log.pickupPass.relationship } : null,
      /** The security officer who handled it at the gate. */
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

/** The counters on each school role's home screen. */
export async function getDashboard(scope: MembershipScope) {
  const organizationId = scope.organizationId;
  const now = new Date();
  const date = localDate(now);
  const visible = await visibleStudents(scope);

  const students = await prisma.student.findMany({
    where: { AND: [visible, { status: 'active' }] },
    select: { id: true, fullName: true, schoolClass: { select: { id: true, name: true } }, attendance: { where: { date } } },
  });
  const days = students.map((student) => dayView(student.attendance[0]));
  const count = (status: string) => days.filter((day) => day.status === status).length;
  const attendance = {
    students: students.length,
    present: count('present'),
    late: count('late'),
    absent: count('absent'),
    notMarked: count('not_marked'),
    onCampus: days.filter((day) => day.onCampus).length,
    /** Stepped out of the compound and expected back today. */
    checkedOut: days.filter((day) => day.awayAt !== null && day.checkOutAt === null).length,
    releasedToday: days.filter((day) => day.checkOutAt !== null).length,
  };

  if (scope.role === 'parent') {
    const [pendingChildren, activePickupPasses] = await Promise.all([
      prisma.student.count({ where: { organizationId, parentMembershipId: scope.membershipId, status: 'pending' } }),
      prisma.pickupPass.count({ where: { parentMembershipId: scope.membershipId, status: 'active', validTo: { gte: now } } }),
    ]);
    return {
      role: scope.role,
      children: students.map((student, index) => ({
        id: student.id,
        fullName: student.fullName,
        class: student.schoolClass,
        today: days[index],
      })),
      pendingChildren,
      activePickupPasses,
    };
  }

  if (scope.role === 'teacher') {
    const membership = await prisma.membership.findUnique({
      where: { id: scope.membershipId },
      select: { schoolClass: { select: { id: true, name: true } } },
    });
    return { role: scope.role, class: membership?.schoolClass ?? null, ...attendance };
  }

  const activePickupPasses = await prisma.pickupPass.count({ where: { organizationId, status: 'active', validTo: { gte: now } } });
  if (scope.role === 'school_security') {
    const arrivedToday = days.filter((day) => day.checkInAt !== null).length;
    return {
      role: scope.role,
      onCampus: attendance.onCampus,
      arrivedToday,
      checkedOut: attendance.checkedOut,
      releasedToday: attendance.releasedToday,
      activePickupPasses,
    };
  }

  const member = { organizationId, status: 'active' as const };
  const [teachers, parents, security, classes, pendingMembers, pendingStudents, pendingChangeRequests] = await Promise.all([
    prisma.membership.count({ where: { ...member, role: 'teacher' } }),
    prisma.membership.count({ where: { ...member, role: 'parent' } }),
    prisma.membership.count({ where: { ...member, role: 'school_security' } }),
    prisma.schoolClass.count({ where: { organizationId } }),
    prisma.membership.count({ where: { organizationId, status: 'pending' } }),
    prisma.student.count({ where: { organizationId, status: 'pending' } }),
    prisma.membership.count({ where: { organizationId, requestedClassId: { not: null } } }),
  ]);

  return {
    role: scope.role,
    enrolledStudents: attendance.students,
    presentToday: attendance.present + attendance.late,
    lateToday: attendance.late,
    absentToday: attendance.absent,
    notMarkedToday: attendance.notMarked,
    onCampus: attendance.onCampus,
    checkedOut: attendance.checkedOut,
    releasedToday: attendance.releasedToday,
    teachers,
    parents,
    security,
    classes,
    pendingApprovals: pendingMembers + pendingStudents,
    pendingMembers,
    pendingStudents,
    pendingChangeRequests,
    activePickupPasses,
  };
}

// ---------------------------------------------------------------------------
// Student photos
// ---------------------------------------------------------------------------

/** The stored photo of a student the caller is allowed to see. */
export async function studentPhotoFile(scope: MembershipScope, studentId: number): Promise<string | null> {
  return (await findVisibleStudent(scope, studentId)).photoFile;
}

/**
 * Sets (or with null, removes) a student's photo. The parent of the child or
 * the school admin may do this. Returns the previous file so it can be deleted.
 */
export async function setStudentPhoto(auth: AuthContext, scope: MembershipScope, studentId: number, fileName: string | null, context: RequestContext) {
  const student = await findVisibleStudent(scope, studentId);
  await prisma.student.update({ where: { id: student.id }, data: { photoFile: fileName } });
  void audit(fileName ? 'student.photo_set' : 'student.photo_removed', context, { userId: auth.userId, metadata: { studentId } });
  return { previous: student.photoFile, ...(await getStudent(scope, studentId)) };
}
