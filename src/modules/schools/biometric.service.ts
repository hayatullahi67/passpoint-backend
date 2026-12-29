import type { RequestContext } from '../../lib/audit.js';
import { createHash, randomBytes } from 'node:crypto';
import { audit } from '../../lib/audit.js';
import { inBackground } from '../../lib/background.js';
import { localDate } from '../../lib/codes.js';
import { AppError, badRequest, forbidden, notFound } from '../../lib/errors.js';
import { cosineSimilarity, normaliseEmbedding, type InvalidEmbeddingError } from '../../lib/embedding.js';
import { prisma } from '../../lib/prisma.js';
import type { AuthContext, MembershipScope } from '../auth/tokens.js';
import { BIOMETRIC_MODEL_VERSION, BIOMETRIC_NOTICE } from './biometric.notice.js';
import { BIOMETRIC_KEY_VERSION, biometricsReady, decryptEmbedding, encryptEmbedding } from './biometric.crypto.js';
import { logGate, pickupGateResult, pickupInclude, pickupView, studentGateResult, studentInclude, studentView } from './school.service.js';

const DEFAULT_SETTINGS = { codeEnabled: true, faceEnabled: false, defaultMethod: 'code', faceThreshold: 0.363, faceMargin: 0.05 } as const;
const tokenHash = (value: string) => createHash('sha256').update(value).digest('hex');

export type FaceGateAction = 'check_in' | 'check_out' | 'release' | 'deny';

async function issueGateAuthorization(auth: AuthContext, scope: MembershipScope, action: FaceGateAction, studentId: number, pickupPassId?: number) {
  const token = randomBytes(32).toString('base64url');
  await prisma.faceGateAuthorization.create({ data: { id: tokenHash(token), organizationId: scope.organizationId, officerId: auth.userId, studentId, pickupPassId: pickupPassId ?? null, action, expiresAt: new Date(Date.now() + 60_000) } });
  // Proofs only live for a minute; clear the ones that have expired so the
  // table cannot grow without limit. Nothing needs them after they expire.
  inBackground(prisma.faceGateAuthorization.deleteMany({ where: { expiresAt: { lt: new Date() } } }));
  return token;
}

export async function consumeFaceAuthorization(auth: AuthContext, scope: MembershipScope, token: string, action: FaceGateAction, studentId?: number, pickupPassId?: number) {
  const updated = await prisma.faceGateAuthorization.updateMany({ where: { id: tokenHash(token), organizationId: scope.organizationId, officerId: auth.userId, action, ...(studentId === undefined ? {} : { studentId }), pickupPassId: pickupPassId ?? null, usedAt: null, expiresAt: { gt: new Date() } }, data: { usedAt: new Date() } });
  if (!updated.count) throw forbidden('INVALID_FACE_AUTHORIZATION', 'The face identification confirmation has expired or was already used.');
}

function unavailable(): never {
  throw new AppError(503, 'BIOMETRICS_UNAVAILABLE', 'Face identification is not available for this school.');
}

function assertConfigured(): void {
  if (!biometricsReady()) unavailable();
}

function notice() {
  return { ...BIOMETRIC_NOTICE, enrolmentAvailable: BIOMETRIC_NOTICE.status === 'approved' && biometricsReady() };
}

/** The approved-or-draft notice shown to a person before any biometric choice. */
export function biometricNotice() {
  return { notice: notice() };
}

async function settingsFor(organizationId: number) {
  return (await prisma.schoolGateSettings.findUnique({ where: { organizationId } })) ?? DEFAULT_SETTINGS;
}

async function requireFaceEnabled(organizationId: number) {
  assertConfigured();
  if (BIOMETRIC_NOTICE.status !== 'approved') unavailable();
  const settings = await settingsFor(organizationId);
  if (!settings.faceEnabled) unavailable();
  return settings;
}

async function requireStudent(scope: MembershipScope, studentId: number) {
  const student = await prisma.student.findFirst({
    where: { id: studentId, organizationId: scope.organizationId },
    include: studentInclude(localDate()),
  });
  if (!student) throw notFound('STUDENT_NOT_FOUND', 'That student was not found.');
  return student;
}

async function latestStudentConsent(organizationId: number, studentId: number) {
  return prisma.biometricConsent.findFirst({ where: { organizationId, studentId, subjectType: 'student' }, orderBy: { id: 'desc' } });
}

/** What a caller needs to know about the current notice before showing a choice. */
function gateSettingsView(settings: Awaited<ReturnType<typeof settingsFor>>) {
  return {
    ...settings,
    faceOperational: biometricsReady() && BIOMETRIC_NOTICE.status === 'approved' && settings.faceEnabled,
    noticeStatus: BIOMETRIC_NOTICE.status,
    noticeVersion: BIOMETRIC_NOTICE.version,
  };
}

export async function gateSettings(scope: MembershipScope) {
  return { settings: gateSettingsView(await settingsFor(scope.organizationId)) };
}

/** The gate's code path: refuses code lookups and code actions when the school has turned codes off. */
export async function assertCodeGateEnabled(organizationId: number): Promise<void> {
  const settings = await settingsFor(organizationId);
  if (!settings.codeEnabled) {
    throw forbidden('CODE_GATE_DISABLED', 'Code identification is turned off for this school. Use face identification.');
  }
}

export async function updateGateSettings(auth: AuthContext, scope: MembershipScope, changes: Partial<{ codeEnabled: boolean; faceEnabled: boolean; defaultMethod: 'code' | 'face'; faceThreshold: number; faceMargin: number }>, context: RequestContext) {
  if (changes.faceEnabled && (!biometricsReady() || BIOMETRIC_NOTICE.status !== 'approved')) {
    throw badRequest('FACE_IDENTIFICATION_NOT_READY', 'Face identification cannot be enabled until its approved notice and server configuration are in place.');
  }
  const current = await settingsFor(scope.organizationId);
  const next = { ...current, ...changes };
  if (!next.codeEnabled && !next.faceEnabled) throw badRequest('NO_GATE_METHOD', 'Enable at least one gate identification method.');
  if (next.defaultMethod === 'face' && !next.faceEnabled) throw badRequest('FACE_NOT_ENABLED', 'Face cannot be the default while it is disabled.');
  const settings = await prisma.schoolGateSettings.upsert({ where: { organizationId: scope.organizationId }, create: { organizationId: scope.organizationId, ...next, updatedById: auth.userId }, update: { ...changes, updatedById: auth.userId } });
  void audit('school.biometric_gate_settings_updated', context, { userId: auth.userId, metadata: { organizationId: scope.organizationId, changes } });
  return { settings: gateSettingsView(settings) };
}

export async function studentConsent(scope: MembershipScope, studentId: number) {
  const student = await requireStudent(scope, studentId);
  if (scope.role === 'parent' && student.parentMembershipId !== scope.membershipId) throw notFound('STUDENT_NOT_FOUND', 'That student was not found.');
  const consent = await latestStudentConsent(scope.organizationId, studentId);
  const template = await prisma.biometricTemplate.findFirst({ where: { organizationId: scope.organizationId, studentId, subjectType: 'student', status: 'active' }, select: { id: true, createdAt: true } });
  return { notice: notice(), consent: consent ? { decision: consent.decision, version: consent.consentVersion, recordedAt: consent.recordedAt } : null, enrolled: !!template, enrolledAt: template?.createdAt ?? null };
}

export async function recordStudentConsent(auth: AuthContext, scope: MembershipScope, studentId: number, decision: 'granted' | 'declined' | 'withdrawn', context: RequestContext) {
  // Nobody can agree to a notice that is not approved yet, so no consent is recorded while it is a draft.
  if (BIOMETRIC_NOTICE.status !== 'approved') {
    throw badRequest('BIOMETRIC_NOTICE_NOT_APPROVED', 'Biometric consent cannot be recorded until the notice is approved.');
  }
  const student = await requireStudent(scope, studentId);
  if (scope.role !== 'parent' || student.parentMembershipId !== scope.membershipId) throw forbidden('PARENT_CONSENT_REQUIRED', 'Only the student\'s linked parent may decide biometric consent.');
  const consent = await prisma.biometricConsent.create({ data: { organizationId: scope.organizationId, subjectType: 'student', studentId, guardianMembershipId: scope.membershipId, guardianUserId: auth.userId, consentVersion: BIOMETRIC_NOTICE.version, decision, recordedById: auth.userId, ip: context.ip } });
  if (decision !== 'granted') await prisma.biometricTemplate.updateMany({ where: { organizationId: scope.organizationId, studentId, status: 'active' }, data: { status: 'revoked', revokedAt: new Date() } });
  void audit('school.biometric_student_consent', context, { userId: auth.userId, metadata: { studentId, decision, version: BIOMETRIC_NOTICE.version } });
  return { notice: notice(), consent: { decision: consent.decision, version: consent.consentVersion, recordedAt: consent.recordedAt }, enrolled: false };
}

async function mayEnrol(auth: AuthContext, scope: MembershipScope, studentId?: number) {
  if (scope.role === 'school_admin') return;
  const membership = await prisma.membership.findFirst({
    where: { id: scope.membershipId, userId: auth.userId, organizationId: scope.organizationId, status: 'active' },
    select: { role: true, classId: true, canEnrolBiometrics: true },
  });
  if (membership?.canEnrolBiometrics) return;
  // A class teacher may enrol the students of the class the admin assigned to them.
  if (membership?.role === 'teacher' && membership.classId !== null && studentId !== undefined) {
    const student = await prisma.student.findFirst({ where: { id: studentId, organizationId: scope.organizationId }, select: { classId: true } });
    if (student && student.classId === membership.classId) return;
  }
  throw forbidden('BIOMETRIC_ENROLMENT_NOT_ALLOWED', 'Your account is not allowed to enrol face templates.');
}

export async function enrolStudentFace(auth: AuthContext, scope: MembershipScope, studentId: number, values: number[], quality: number | undefined, context: RequestContext) {
  await mayEnrol(auth, scope, studentId);
  await requireFaceEnabled(scope.organizationId);
  const student = await requireStudent(scope, studentId);
  if (student.status !== 'active') throw badRequest('STUDENT_NOT_ACTIVE', 'Only active students can be enrolled.');
  const consent = await latestStudentConsent(scope.organizationId, studentId);
  // The consent must be for the current notice: a consent given to an older
  // wording stops counting once the notice version changes.
  if (consent?.decision !== 'granted' || consent.consentVersion !== BIOMETRIC_NOTICE.version) {
    throw forbidden('BIOMETRIC_CONSENT_REQUIRED', 'A current parent consent for this notice is required before face enrolment.');
  }
  const vector = normaliseEmbedding(values);
  // Keep one current supervised template per student. A new successful capture
  // replaces the earlier eligible template atomically; failed encryption or
  // insertion leaves the earlier template untouched.
  const template = await prisma.$transaction(async (tx) => {
    const created = await tx.biometricTemplate.create({ data: { organizationId: scope.organizationId, subjectType: 'student', studentId, modelVersion: BIOMETRIC_MODEL_VERSION, embedding: new Uint8Array(encryptEmbedding(vector)), embeddingDim: vector.length, keyVersion: BIOMETRIC_KEY_VERSION, quality: quality ?? null, createdById: auth.userId } });
    await tx.biometricTemplate.updateMany({ where: { organizationId: scope.organizationId, studentId, status: 'active', id: { not: created.id } }, data: { status: 'revoked', revokedAt: new Date() } });
    return created;
  });
  void audit('school.biometric_student_enrolled', context, { userId: auth.userId, metadata: { studentId, templateId: template.id } });
  return { enrolled: true, enrolledAt: template.createdAt };
}

export async function removeStudentFace(auth: AuthContext, scope: MembershipScope, studentId: number, context: RequestContext) {
  await mayEnrol(auth, scope, studentId);
  await requireStudent(scope, studentId);
  await prisma.biometricTemplate.updateMany({ where: { organizationId: scope.organizationId, studentId, status: 'active' }, data: { status: 'revoked', revokedAt: new Date() } });
  void audit('school.biometric_student_removed', context, { userId: auth.userId, metadata: { studentId } });
}

export async function enrolCollectorFace(auth: AuthContext, scope: MembershipScope, passId: number, values: number[], quality: number | undefined, context: RequestContext, collectorConfirmed: boolean) {
  await mayEnrol(auth, scope); await requireFaceEnabled(scope.organizationId);
  if (!collectorConfirmed) throw forbidden('COLLECTOR_CONSENT_REQUIRED', 'The collector must personally confirm consent before face enrolment.');
  const pass = await prisma.pickupPass.findFirst({ where: { id: passId, organizationId: scope.organizationId, status: 'active', validTo: { gte: new Date() } }, select: { id: true, collectorName: true } });
  if (!pass) throw notFound('PICKUP_PASS_NOT_FOUND', 'That active pickup pass was not found.');
  const vector = normaliseEmbedding(values);
  // One transaction: cancelling/failed capture cannot leave a collector-consent
  // record without its matching supervised template.
  const template = await prisma.$transaction(async (tx) => {
    // A renewed in-person capture replaces any earlier active template for the
    // same one-time pass. It cannot accumulate duplicate eligible templates.
    await tx.biometricTemplate.updateMany({ where: { organizationId: scope.organizationId, pickupPassId: passId, status: 'active' }, data: { status: 'revoked', revokedAt: new Date() } });
    await tx.biometricConsent.create({ data: { organizationId: scope.organizationId, subjectType: 'collector', pickupPassId: pass.id, collectorName: pass.collectorName, consentVersion: BIOMETRIC_NOTICE.version, decision: 'granted', recordedById: auth.userId, ip: context.ip } });
    return tx.biometricTemplate.create({ data: { organizationId: scope.organizationId, subjectType: 'collector', pickupPassId: passId, modelVersion: BIOMETRIC_MODEL_VERSION, embedding: new Uint8Array(encryptEmbedding(vector)), embeddingDim: vector.length, keyVersion: BIOMETRIC_KEY_VERSION, quality: quality ?? null, createdById: auth.userId } });
  });
  void audit('school.biometric_collector_enrolled', context, { userId: auth.userId, metadata: { pickupPassId: passId, templateId: template.id } });
  return { enrolled: true, enrolledAt: template.createdAt };
}

export async function setMemberPermission(auth: AuthContext, scope: MembershipScope, membershipId: number, canEnrolBiometrics: boolean, context: RequestContext) {
  const { count } = await prisma.membership.updateMany({ where: { id: membershipId, organizationId: scope.organizationId, role: { in: ['teacher', 'school_security'] } }, data: { canEnrolBiometrics } });
  if (!count) throw notFound('MEMBER_NOT_FOUND', 'That staff member was not found in your school.');
  void audit('school.biometric_permission_updated', context, { userId: auth.userId, metadata: { membershipId, canEnrolBiometrics } });
  return { membershipId, canEnrolBiometrics };
}

export async function identifyFace(auth: AuthContext, scope: MembershipScope, values: number[]) {
  const settings = await requireFaceEnabled(scope.organizationId);
  const probe = normaliseEmbedding(values);
  const now = new Date();
  // "Today" means the school's day (APP_TIMEZONE), the same day the code path
  // and check-in use — never the UTC calendar date.
  const date = localDate(now);
  const templates = await prisma.biometricTemplate.findMany({ where: { organizationId: scope.organizationId, status: 'active', method: 'face', modelVersion: BIOMETRIC_MODEL_VERSION, OR: [{ student: { status: 'active' } }, { pickupPass: { status: 'active', validFrom: { lte: now }, validTo: { gte: now }, student: { status: 'active' } } }] }, include: { student: { include: studentInclude(date) }, pickupPass: { include: pickupInclude } } });
  const candidates = templates.flatMap((template) => { try { return [{ template, score: cosineSimilarity(probe, decryptEmbedding(Buffer.from(template.embedding), template.embeddingDim)) }]; } catch { return []; } }).filter((candidate) => candidate.score >= settings.faceThreshold).sort((a, b) => b.score - a.score);
  if (!candidates.length) {
    await logGate(scope.organizationId, auth.userId, { code: 'FACE', action: 'arrival', result: 'denied', reason: 'face_no_match', method: 'face' });
    return { kind: 'none' as const, verdict: 'no_match', message: 'No eligible face match was found.' };
  }
  if (candidates.length > 1 && candidates[0]!.score - candidates[1]!.score < settings.faceMargin) {
    await logGate(scope.organizationId, auth.userId, { code: 'FACE', action: 'arrival', result: 'denied', reason: 'face_multiple_matches', method: 'face' });
    return { kind: 'ambiguous' as const, verdict: 'multiple_matches', message: 'More than one person matched. Try again with only the student or collector in view, or use a code.' };
  }
  const candidate = candidates[0]!;
  if (candidate.template.subjectType === 'student' && candidate.template.student) {
    const student = candidate.template.student;
    const gate = studentGateResult(student);
    const faceAuthorizations = {
      ...(gate.canCheckIn || gate.canReturn ? { checkIn: await issueGateAuthorization(auth, scope, 'check_in', student.id) } : {}),
      ...(gate.canCheckOut ? { checkOut: await issueGateAuthorization(auth, scope, 'check_out', student.id) } : {}),
      ...(gate.canRelease ? { release: await issueGateAuthorization(auth, scope, 'release', student.id) } : {}),
    };
    return { kind: 'student' as const, method: 'face' as const, faceAuthorizations, score: candidate.score, verdict: gate.verdict, message: gate.canReturn ? 'Face identified. Confirm check in to return.' : gate.verdict === 'valid' ? 'Face identified. Review and confirm the gate action.' : 'Face identified, but the gate action is not currently allowed.', canCheckIn: gate.canCheckIn, canCheckOut: gate.canCheckOut, canReturn: gate.canReturn, canRelease: gate.canRelease, student: studentView(student), pickupPass: null };
  }
  const pass = candidate.template.pickupPass;
  if (!pass) return { kind: 'none' as const, verdict: 'no_match', message: 'No eligible face match was found.' };
  const student = await prisma.student.findUniqueOrThrow({ where: { id: pass.studentId }, include: studentInclude(date) });
  const gate = pickupGateResult(pass, student, now);
  const faceAuthorizations = {
    ...(gate.canRelease ? { release: await issueGateAuthorization(auth, scope, 'release', student.id, pass.id) } : {}),
    deny: await issueGateAuthorization(auth, scope, 'deny', student.id, pass.id),
  };
  return { kind: 'pickup_pass' as const, method: 'face' as const, faceAuthorizations, score: candidate.score, verdict: gate.outcome, message: gate.outcome === 'valid' ? 'Collector identified. Review and confirm release.' : 'Collector identified, but the gate action is not currently allowed.', canCheckIn: false, canRelease: gate.canRelease, student: studentView(student), pickupPass: pickupView(pass, now) };
}
