import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { localDate } from '../src/lib/codes.js';
import { prisma } from '../src/lib/prisma.js';
import { hashPassword } from '../src/modules/auth/password.js';
import { BIOMETRIC_NOTICE } from '../src/modules/schools/biometric.notice.js';
import { resetDatabase } from './helpers.js';

const app = createApp();
const PASSWORD = 'correct horse battery';
const KEY = Buffer.alloc(32, 7).toString('base64');
const HOUR = 60 * 60 * 1000;
const TODAY = localDate();

let passwordHash: string;

interface School {
  organizationId: number;
  classId: number;
  adminUserId: number;
  admin: string;
  teacher: string;
  teacherMembershipId: number;
  parent: string;
  parentMembershipId: number;
  security: string;
  securityMembershipId: number;
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const get = (path: string, token: string) => request(app).get(path).set(bearer(token));
const post = (path: string, token: string, body: object = {}) => request(app).post(path).set(bearer(token)).send(body);
const patch = (path: string, token: string, body: object = {}) => request(app).patch(path).set(bearer(token)).send(body);

/** A 128-number face template: one direction per person, so two people have a score of 0. */
const vector = (index: number) => {
  const values = Array<number>(128).fill(0);
  values[index] = 1;
  return values;
};

async function signIn(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ identifier: email, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.accessToken;
}

async function seedSchool(tag: string): Promise<School> {
  const person = (fullName: string, role: string) =>
    prisma.user.create({ data: { fullName, email: `${role}@${tag}.test`, passwordHash } });
  const adminUser = await person(`Admin ${tag}`, 'admin');
  const organization = await prisma.organization.create({
    data: { type: 'school', name: `${tag} Academy`, schoolType: 'primary', address: 'Ikeja', status: 'active', createdById: adminUser.id },
  });
  const organizationId = organization.id;
  const schoolClass = await prisma.schoolClass.create({ data: { organizationId, name: 'Primary 1' } });

  const teacherUser = await person(`Teacher ${tag}`, 'teacher');
  const parentUser = await person(`Parent ${tag}`, 'parent');
  const securityUser = await person(`Officer ${tag}`, 'security');

  const member = (userId: number, role: 'school_admin' | 'teacher' | 'parent' | 'school_security', extra: object = {}) =>
    prisma.membership.create({ data: { userId, organizationId, role, status: 'active', ...extra } });
  await member(adminUser.id, 'school_admin');
  const teacher = await member(teacherUser.id, 'teacher', { classId: schoolClass.id });
  const parent = await member(parentUser.id, 'parent');
  const security = await member(securityUser.id, 'school_security');

  return {
    organizationId,
    classId: schoolClass.id,
    adminUserId: adminUser.id,
    admin: await signIn(`admin@${tag}.test`),
    teacher: await signIn(`teacher@${tag}.test`),
    teacherMembershipId: teacher.id,
    parent: await signIn(`parent@${tag}.test`),
    parentMembershipId: parent.id,
    security: await signIn(`security@${tag}.test`),
    securityMembershipId: security.id,
  };
}

let school: School;

/** A child enrolled by the parent and approved by the admin. */
async function enrolledChild(s: School = school): Promise<{ id: number; code: string }> {
  const created = await post('/api/school/students', s.parent, { fullName: 'David Oladimeji', classId: s.classId });
  expect(created.status).toBe(201);
  const approved = await patch(`/api/school-admin/students/${created.body.student.id}/status`, s.admin, { status: 'active' });
  expect(approved.status).toBe(200);
  return approved.body.student;
}

async function grantConsent(studentId: number, decision = 'granted') {
  const res = await post(`/api/school/students/${studentId}/biometric-consent`, school.parent, { decision });
  expect(res.status).toBe(200);
  return res;
}

async function enrol(studentId: number, embedding: number[], token = school.admin) {
  return post(`/api/school/students/${studentId}/biometrics/face`, token, { embedding });
}

/** Turns face identification on for the seeded school (the notice is approved and the test env has a key). */
async function enableFace() {
  const res = await patch('/api/school-admin/gate-settings', school.admin, { faceEnabled: true });
  expect(res.status).toBe(200);
  return res;
}

beforeEach(async () => {
  passwordHash ??= await hashPassword(PASSWORD);
  await resetDatabase();
  env.BIOMETRIC_ENABLED = true;
  env.BIOMETRIC_ENCRYPTION_KEY = KEY;
  school = await seedSchool('apex');
});

afterAll(() => prisma.$disconnect());

describe('gate settings', () => {
  it('keeps face off by default and only the admin can turn it on', async () => {
    const defaults = await get('/api/school/gate/settings', school.parent);
    expect(defaults.status).toBe(200);
    expect(defaults.body.settings).toMatchObject({
      codeEnabled: true,
      faceEnabled: false,
      defaultMethod: 'code',
      faceOperational: false,
      noticeStatus: 'approved',
      noticeVersion: BIOMETRIC_NOTICE.version,
    });

    const refused = await post('/api/school/gate/identify-face', school.security, { embedding: vector(0) });
    expect(refused.status).toBe(503);
    expect(refused.body.error.code).toBe('BIOMETRICS_UNAVAILABLE');

    expect((await patch('/api/school-admin/gate-settings', school.teacher, { faceEnabled: true })).status).toBe(403);
    expect((await patch('/api/school-admin/gate-settings', school.security, { faceEnabled: true })).status).toBe(403);

    const enabled = await enableFace();
    expect(enabled.body.settings).toMatchObject({ faceEnabled: true, faceOperational: true });

    // At least one method must stay on, and face cannot be the default while it is off.
    const none = await patch('/api/school-admin/gate-settings', school.admin, { codeEnabled: false, faceEnabled: false });
    expect(none.status).toBe(400);
    expect(none.body.error.code).toBe('NO_GATE_METHOD');
    const faceDefault = await patch('/api/school-admin/gate-settings', school.admin, { faceEnabled: false, defaultMethod: 'face' });
    expect(faceDefault.status).toBe(400);
    expect(faceDefault.body.error.code).toBe('FACE_NOT_ENABLED');
  });
});

describe('consent', () => {
  it('records parent consent only for an approved notice, and only the linked parent may decide', async () => {
    const child = await enrolledChild();

    const teacherAttempt = await post(`/api/school/students/${child.id}/biometric-consent`, school.teacher, { decision: 'granted' });
    expect(teacherAttempt.status).toBe(403);
    const officerAttempt = await post(`/api/school/students/${child.id}/biometric-consent`, school.security, { decision: 'granted' });
    expect(officerAttempt.status).toBe(403);

    const wasStatus = BIOMETRIC_NOTICE.status;
    BIOMETRIC_NOTICE.status = 'draft';
    try {
      const blocked = await post(`/api/school/students/${child.id}/biometric-consent`, school.parent, { decision: 'granted' });
      expect(blocked.status).toBe(400);
      expect(blocked.body.error.code).toBe('BIOMETRIC_NOTICE_NOT_APPROVED');
    } finally {
      BIOMETRIC_NOTICE.status = wasStatus;
    }

    const granted = await grantConsent(child.id);
    expect(granted.body).toMatchObject({ consent: { decision: 'granted', version: BIOMETRIC_NOTICE.version }, enrolled: false });

    const viewed = await get(`/api/school/students/${child.id}/biometric-consent`, school.parent);
    expect(viewed.body).toMatchObject({ consent: { decision: 'granted' }, enrolled: false, notice: { status: 'approved', enrolmentAvailable: true } });

    // Another parent's child is not reachable.
    const other = await seedSchool('brook');
    const foreign = await get(`/api/school/students/${child.id}/biometric-consent`, other.parent);
    expect(foreign.status).toBe(404);
  });
});

describe('student enrolment', () => {
  it('requires a current-version granted consent and an allowed staff member', async () => {
    await enableFace();
    const child = await enrolledChild();

    // No consent yet.
    const noConsent = await enrol(child.id, vector(0));
    expect(noConsent.status).toBe(403);
    expect(noConsent.body.error.code).toBe('BIOMETRIC_CONSENT_REQUIRED');

    // A consent to an older notice wording no longer counts.
    await prisma.biometricConsent.create({
      data: {
        organizationId: school.organizationId,
        subjectType: 'student',
        studentId: child.id,
        guardianMembershipId: school.parentMembershipId,
        guardianUserId: school.adminUserId,
        consentVersion: '2025-01-01',
        decision: 'granted',
        recordedById: school.adminUserId,
      },
    });
    const stale = await enrol(child.id, vector(0));
    expect(stale.status).toBe(403);
    expect(stale.body.error.code).toBe('BIOMETRIC_CONSENT_REQUIRED');

    await grantConsent(child.id);

    // A security officer cannot enrol until the admin allows it; the admin always can.
    const byOfficer = await enrol(child.id, vector(0), school.security);
    expect(byOfficer.status).toBe(403);
    expect(byOfficer.body.error.code).toBe('BIOMETRIC_ENROLMENT_NOT_ALLOWED');
    // A teacher of another class cannot enrol this child either.
    const otherClass = await prisma.schoolClass.create({ data: { organizationId: school.organizationId, name: 'Primary 2' } });
    await prisma.membership.update({ where: { id: school.teacherMembershipId }, data: { classId: otherClass.id } });
    const otherClassTeacher = await enrol(child.id, vector(0), school.teacher);
    expect(otherClassTeacher.status).toBe(403);
    expect(otherClassTeacher.body.error.code).toBe('BIOMETRIC_ENROLMENT_NOT_ALLOWED');
    await prisma.membership.update({ where: { id: school.teacherMembershipId }, data: { classId: school.classId } });

    const enrolled = await enrol(child.id, vector(0));
    expect(enrolled.status).toBe(201);
    expect(enrolled.body.enrolled).toBe(true);

    const templates = await prisma.biometricTemplate.findMany({ where: { studentId: child.id } });
    expect(templates).toHaveLength(1);
    expect(templates[0]).toMatchObject({ subjectType: 'student', status: 'active', modelVersion: 'sface_v1', embeddingDim: 128 });
    // Encrypted at rest: 12-byte IV + 16-byte tag + 128 float32, never the plain vector.
    expect(templates[0]!.embedding.length).toBe(12 + 16 + 128 * 4);

    // The class teacher can enrol the students of their own class without any extra permission.
    const byClassTeacher = await enrol(child.id, vector(0), school.teacher);
    expect(byClassTeacher.status).toBe(201);
    expect(await prisma.biometricTemplate.count({ where: { studentId: child.id, status: 'active' } })).toBe(1);

    // The permission is visible to the member's own session so the app can show (or hide) enrolment controls.
    const before = await get('/api/auth/me', school.teacher);
    expect(before.body.activeMembership).toMatchObject({ role: 'teacher', canEnrolBiometrics: false });

    const permission = await patch(`/api/school-admin/members/${school.teacherMembershipId}/biometric-permission`, school.admin, { canEnrolBiometrics: true });
    expect(permission.status).toBe(200);
    const after = await get('/api/auth/me', school.teacher);
    expect(after.body.activeMembership).toMatchObject({ role: 'teacher', canEnrolBiometrics: true });
    const again = await enrol(child.id, vector(0), school.teacher);
    expect(again.status).toBe(201);
    const active = await prisma.biometricTemplate.findMany({ where: { studentId: child.id, status: 'active' } });
    expect(active).toHaveLength(1);

    // Withdrawal makes the template ineligible at once.
    await grantConsent(child.id, 'withdrawn');
    expect(await prisma.biometricTemplate.count({ where: { studentId: child.id, status: 'active' } })).toBe(0);
  });

  it('refuses enrolment while face is switched off for the school', async () => {
    const child = await enrolledChild();
    await grantConsent(child.id);
    const off = await enrol(child.id, vector(0));
    expect(off.status).toBe(503);
    expect(off.body.error.code).toBe('BIOMETRICS_UNAVAILABLE');
  });
});

describe('face identification', () => {
  it('identifies a consented student, issues single-use action proofs, and records the method at the gate', async () => {
    await enableFace();
    const child = await enrolledChild();
    await grantConsent(child.id);
    expect((await enrol(child.id, vector(0))).status).toBe(201);

    const identified = await post('/api/school/gate/identify-face', school.security, { embedding: vector(0) });
    expect(identified.status).toBe(200);
    expect(identified.body).toMatchObject({
      kind: 'student',
      method: 'face',
      verdict: 'valid',
      canCheckIn: true,
      canRelease: false,
      student: { id: child.id, fullName: 'David Oladimeji' },
      pickupPass: null,
    });
    expect(identified.body.score).toBeCloseTo(1, 5);
    const checkInToken = identified.body.faceAuthorizations.checkIn as string;
    expect(checkInToken.length).toBeGreaterThanOrEqual(20);
    expect(identified.body.faceAuthorizations.release).toBeUndefined();

    // Face actions need the proof the server just issued.
    const noProof = await post(`/api/school/gate/students/${child.id}/check-in`, school.security, { method: 'face' });
    expect(noProof.status).toBe(403);
    expect(noProof.body.error.code).toBe('INVALID_FACE_AUTHORIZATION');
    const bogus = await post(`/api/school/gate/students/${child.id}/check-in`, school.security, { method: 'face', faceAuthorization: 'x'.repeat(43) });
    expect(bogus.status).toBe(403);
    expect(bogus.body.error.code).toBe('INVALID_FACE_AUTHORIZATION');

    const checkedIn = await post(`/api/school/gate/students/${child.id}/check-in`, school.security, { method: 'face', faceAuthorization: checkInToken });
    expect(checkedIn.status).toBe(200);
    expect(checkedIn.body.student.today).toMatchObject({ status: 'present', onCampus: true });
    expect(checkedIn.body.student.today.checkInAt).not.toBeNull();

    const log = await prisma.schoolGateLog.findFirst({ where: { studentId: child.id, result: 'success' }, orderBy: { id: 'desc' } });
    expect(log).toMatchObject({ action: 'arrival', result: 'success', method: 'face' });

    // The same proof cannot be replayed.
    const replay = await post(`/api/school/gate/students/${child.id}/check-in`, school.security, { method: 'face', faceAuthorization: checkInToken });
    expect(replay.status).toBe(403);
    expect(replay.body.error.code).toBe('INVALID_FACE_AUTHORIZATION');

    // Identified again while on the premises: the child may step out, but not
    // be released for the day (a pickup pass is required for that).
    const again = await post('/api/school/gate/identify-face', school.security, { embedding: vector(0) });
    expect(again.body).toMatchObject({ kind: 'student', verdict: 'valid', canCheckIn: false, canCheckOut: true, canReturn: false, canRelease: false });
    expect(again.body.faceAuthorizations.checkOut).toEqual(expect.any(String));
    expect(again.body.faceAuthorizations.release).toBeUndefined();

    // Today's attendance is read on the school's calendar day.
    expect(await prisma.attendance.count({ where: { studentId: child.id, date: TODAY } })).toBe(1);

    // Withdrawing consent stops identification immediately.
    await grantConsent(child.id, 'withdrawn');
    const afterWithdrawal = await post('/api/school/gate/identify-face', school.security, { embedding: vector(0) });
    expect(afterWithdrawal.status).toBe(200);
    expect(afterWithdrawal.body.kind).toBe('none');
    expect(afterWithdrawal.body.verdict).toBe('no_match');
  });

  it('logs failed and ambiguous face attempts as denied, and never matches an unknown face', async () => {
    await enableFace();
    const child = await enrolledChild();
    await grantConsent(child.id);
    expect((await enrol(child.id, vector(0))).status).toBe(201);

    const unknown = await post('/api/school/gate/identify-face', school.security, { embedding: vector(5) });
    expect(unknown.status).toBe(200);
    expect(unknown.body).toMatchObject({ kind: 'none', verdict: 'no_match' });
    const noMatchLog = await prisma.schoolGateLog.findFirst({ where: { reason: 'face_no_match' }, orderBy: { id: 'desc' } });
    expect(noMatchLog).toMatchObject({ method: 'face', result: 'denied', action: 'arrival', studentId: null });

    // A second child with a nearly identical template makes the match ambiguous.
    const sibling = await enrolledChild();
    await grantConsent(sibling.id);
    expect((await enrol(sibling.id, vector(0))).status).toBe(201);
    const ambiguous = await post('/api/school/gate/identify-face', school.security, { embedding: vector(0) });
    expect(ambiguous.status).toBe(200);
    expect(ambiguous.body).toMatchObject({ kind: 'ambiguous', verdict: 'multiple_matches' });
    expect(ambiguous.body.faceAuthorizations).toBeUndefined();
    const ambiguousLog = await prisma.schoolGateLog.findFirst({ where: { reason: 'face_multiple_matches' }, orderBy: { id: 'desc' } });
    expect(ambiguousLog).toMatchObject({ method: 'face', result: 'denied' });
  });

  it('refuses face identification for other roles and when face is off', async () => {
    await enableFace();
    const child = await enrolledChild();
    await grantConsent(child.id);
    await enrol(child.id, vector(0));

    // Only gate security officers use the gate routes.
    expect((await post('/api/school/gate/identify-face', school.admin, { embedding: vector(0) })).status).toBe(403);
    expect((await post('/api/school/gate/identify-face', school.parent, { embedding: vector(0) })).status).toBe(403);
    expect((await post('/api/school/gate/identify-face', school.teacher, { embedding: vector(0) })).status).toBe(403);

    await patch('/api/school-admin/gate-settings', school.admin, { faceEnabled: false });
    const off = await post('/api/school/gate/identify-face', school.security, { embedding: vector(0) });
    expect(off.status).toBe(503);
    expect(off.body.error.code).toBe('BIOMETRICS_UNAVAILABLE');

    // An invalid vector is rejected before any matching.
    await enableFace();
    const bad = await post('/api/school/gate/identify-face', school.security, { embedding: [1, 2, 3] });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('collector face and the pickup pass', () => {
  it('enrols a collector only with in-person confirmation, releases once, and retires the template', async () => {
    await enableFace();
    const child = await enrolledChild();
    const passRes = await post('/api/school/pickup-passes', school.parent, {
      studentId: child.id,
      collectorName: 'Uncle John Doe',
      collectorPhone: '+234 803 999 1111',
      relationship: 'uncle',
      validFrom: new Date(Date.now() - HOUR).toISOString(),
      validTo: new Date(Date.now() + 3 * HOUR).toISOString(),
    });
    expect(passRes.status).toBe(201);
    const pass = passRes.body.pickupPass as { id: number; code: string };

    // The security officer needs biometric enrolment permission first.
    const noPermission = await post(`/api/school/pickup-passes/${pass.id}/collector-face`, school.security, { embedding: vector(2), collectorConfirmed: true });
    expect(noPermission.status).toBe(403);
    expect(noPermission.body.error.code).toBe('BIOMETRIC_ENROLMENT_NOT_ALLOWED');
    await patch(`/api/school-admin/members/${school.securityMembershipId}/biometric-permission`, school.admin, { canEnrolBiometrics: true });

    const unconfirmed = await post(`/api/school/pickup-passes/${pass.id}/collector-face`, school.security, { embedding: vector(2), collectorConfirmed: false });
    expect(unconfirmed.status).toBe(400);

    const enrolled = await post(`/api/school/pickup-passes/${pass.id}/collector-face`, school.security, { embedding: vector(2), collectorConfirmed: true });
    expect(enrolled.status).toBe(201);
    expect(enrolled.body.enrolled).toBe(true);
    const consent = await prisma.biometricConsent.findFirst({ where: { pickupPassId: pass.id } });
    expect(consent).toMatchObject({ subjectType: 'collector', decision: 'granted', collectorName: 'Uncle John Doe', consentVersion: BIOMETRIC_NOTICE.version });

    // The child arrives by card first (code path is on by default).
    expect((await post(`/api/school/gate/students/${child.id}/check-in`, school.security)).status).toBe(200);

    const identified = await post('/api/school/gate/identify-face', school.security, { embedding: vector(2) });
    expect(identified.status).toBe(200);
    expect(identified.body).toMatchObject({
      kind: 'pickup_pass',
      method: 'face',
      verdict: 'valid',
      canCheckIn: false,
      canRelease: true,
      student: { id: child.id },
      pickupPass: { id: pass.id, collectorName: 'Uncle John Doe' },
    });
    const releaseToken = identified.body.faceAuthorizations.release as string;
    expect(releaseToken).toBeTruthy();

    const released = await post(`/api/school/gate/students/${child.id}/release`, school.security, { pickupPassId: pass.id, method: 'face', faceAuthorization: releaseToken });
    expect(released.status).toBe(200);
    expect(released.body.releaseType).toBe('pickup_pass');
    expect(released.body.message).toBe('David Oladimeji has been released to Uncle John Doe.');

    const log = await prisma.schoolGateLog.findFirst({ where: { pickupPassId: pass.id, result: 'success' }, orderBy: { id: 'desc' } });
    expect(log).toMatchObject({ action: 'release', result: 'success', method: 'face' });

    // The pass is used and its collector template is retired with it.
    expect(await prisma.pickupPass.findUnique({ where: { id: pass.id } })).toMatchObject({ status: 'used' });
    expect(await prisma.biometricTemplate.count({ where: { pickupPassId: pass.id, status: 'active' } })).toBe(0);
    const secondLook = await post('/api/school/gate/identify-face', school.security, { embedding: vector(2) });
    expect(secondLook.body).toMatchObject({ kind: 'none', verdict: 'no_match' });

    // The same proof cannot be used again either.
    const reuse = await post(`/api/school/gate/students/${child.id}/release`, school.security, { pickupPassId: pass.id, method: 'face', faceAuthorization: releaseToken });
    expect(reuse.status).toBe(403);
    expect(reuse.body.error.code).toBe('INVALID_FACE_AUTHORIZATION');
  });

  it('lets a permitted officer refuse an identified collector with the issued deny proof', async () => {
    await enableFace();
    const child = await enrolledChild();
    const passRes = await post('/api/school/pickup-passes', school.parent, {
      studentId: child.id,
      collectorName: 'Aunt Mary',
      collectorPhone: '+234 803 999 2222',
      relationship: 'aunt',
      validFrom: new Date(Date.now() - HOUR).toISOString(),
      validTo: new Date(Date.now() + 3 * HOUR).toISOString(),
    });
    const pass = passRes.body.pickupPass as { id: number };
    await patch(`/api/school-admin/members/${school.securityMembershipId}/biometric-permission`, school.admin, { canEnrolBiometrics: true });
    expect((await post(`/api/school/pickup-passes/${pass.id}/collector-face`, school.security, { embedding: vector(3), collectorConfirmed: true })).status).toBe(201);

    const identified = await post('/api/school/gate/identify-face', school.security, { embedding: vector(3) });
    const denyToken = identified.body.faceAuthorizations.deny as string;
    expect(denyToken).toBeTruthy();

    const denied = await post(`/api/school/gate/pickup-passes/${pass.id}/deny`, school.security, { reason: 'No valid ID shown', method: 'face', faceAuthorization: denyToken });
    expect(denied.status).toBe(200);
    const log = await prisma.schoolGateLog.findFirst({ where: { pickupPassId: pass.id, result: 'denied' }, orderBy: { id: 'desc' } });
    expect(log).toMatchObject({ method: 'face', reason: 'officer: No valid ID shown' });

    // Refusing does not use up the pass: the code still works.
    const byCode = await post('/api/school/gate/lookup', school.security, { code: passRes.body.pickupPass.code });
    expect(byCode.body).toMatchObject({ kind: 'pickup_pass', verdict: 'valid', canRelease: true });

    // A deny proof cannot release the child.
    const wrongAction = await post(`/api/school/gate/students/${child.id}/release`, school.security, { pickupPassId: pass.id, method: 'face', faceAuthorization: denyToken });
    expect(wrongAction.status).toBe(403);
    expect(wrongAction.body.error.code).toBe('INVALID_FACE_AUTHORIZATION');
  });
});

describe('code gate switch', () => {
  it('refuses code lookups and code actions when a school turns codes off, while face still works', async () => {
    await enableFace();
    const child = await enrolledChild();
    await grantConsent(child.id);
    await enrol(child.id, vector(0));

    const disabled = await patch('/api/school-admin/gate-settings', school.admin, { codeEnabled: false });
    expect(disabled.status).toBe(200);
    expect(disabled.body.settings).toMatchObject({ codeEnabled: false, faceEnabled: true });

    const lookup = await post('/api/school/gate/lookup', school.security, { code: child.code });
    expect(lookup.status).toBe(403);
    expect(lookup.body.error.code).toBe('CODE_GATE_DISABLED');

    const codeCheckIn = await post(`/api/school/gate/students/${child.id}/check-in`, school.security);
    expect(codeCheckIn.status).toBe(403);
    expect(codeCheckIn.body.error.code).toBe('CODE_GATE_DISABLED');

    // Face identification does not depend on the code switch.
    const identified = await post('/api/school/gate/identify-face', school.security, { embedding: vector(0) });
    expect(identified.status).toBe(200);
    expect(identified.body.kind).toBe('student');
    const checkedIn = await post(`/api/school/gate/students/${child.id}/check-in`, school.security, { method: 'face', faceAuthorization: identified.body.faceAuthorizations.checkIn });
    expect(checkedIn.status).toBe(200);
    expect(checkedIn.body.student.today.onCampus).toBe(true);

    // With face switched off too it would be impossible to run the gate, which the settings refuse.
    const bothOff = await patch('/api/school-admin/gate-settings', school.admin, { codeEnabled: false, faceEnabled: false });
    expect(bothOff.status).toBe(400);
    expect(bothOff.body.error.code).toBe('NO_GATE_METHOD');
  });
});

describe('student check-out and check-in during the day', () => {
  it('lets a checked-in student step out and come back with their code, logging every event', async () => {
    const child = await enrolledChild();

    // Not at school yet: cannot check out.
    const early = await post(`/api/school/gate/students/${child.id}/check-out`, school.security, {});
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe('CHECK_OUT_NOT_ALLOWED');

    // Arrives.
    expect((await post(`/api/school/gate/students/${child.id}/check-in`, school.security, {})).status).toBe(200);

    // On the premises: the gate offers check-out, not release (pickup pass is required).
    const onSite = await post('/api/school/gate/lookup', school.security, { code: child.code });
    expect(onSite.body).toMatchObject({ kind: 'student', canCheckIn: false, canCheckOut: true, canReturn: false, canRelease: false });

    // Steps out.
    const out = await post(`/api/school/gate/students/${child.id}/check-out`, school.security, {});
    expect(out.status).toBe(200);
    expect(out.body.message).toBe('David Oladimeji has checked out.');
    expect(out.body.student.today).toMatchObject({ onCampus: false });
    expect(out.body.student.today.awayAt).not.toBeNull();

    // Cannot step out twice, and cannot leave for the day while away.
    const twice = await post(`/api/school/gate/students/${child.id}/check-out`, school.security, {});
    expect(twice.status).toBe(409);
    expect(twice.body.error.code).toBe('CHECK_OUT_NOT_ALLOWED');
    // Even with a valid pickup pass, a student who is out cannot be released for the day.
    const passRes = await post('/api/school/pickup-passes', school.parent, {
      studentId: child.id,
      collectorName: 'Uncle John Doe',
      collectorPhone: '+234 803 999 1111',
      relationship: 'uncle',
      validFrom: new Date(Date.now() - HOUR).toISOString(),
      validTo: new Date(Date.now() + 3 * HOUR).toISOString(),
    });
    const pass = passRes.body.pickupPass as { id: number };
    const release = await post(`/api/school/gate/students/${child.id}/release`, school.security, { pickupPassId: pass.id });
    expect(release.status).toBe(409);
    expect(release.body.error.details.verdict).toBe('student_away');

    // Away: the gate offers the return.
    const away = await post('/api/school/gate/lookup', school.security, { code: child.code });
    expect(away.body).toMatchObject({ kind: 'student', canCheckOut: false, canReturn: true, canRelease: false });
    expect(away.body.message).toMatch(/checked out earlier/i);

    // Comes back in.
    const back = await post(`/api/school/gate/students/${child.id}/check-in`, school.security, {});
    expect(back.status).toBe(200);
    expect(back.body.message).toBe('David Oladimeji has been checked in again.');
    expect(back.body.student.today).toMatchObject({ onCampus: true });
    expect(back.body.student.today.awayAt).toBeNull();

    // A second arrival on the same day is still refused.
    const again = await post(`/api/school/gate/students/${child.id}/check-in`, school.security, {});
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('ALREADY_CHECKED_IN');

    // Every check-out and check-in is in the gate log, in order.
    const logs = await prisma.schoolGateLog.findMany({ where: { studentId: child.id }, orderBy: { id: 'asc' } });
    expect(logs.map((l) => `${l.action}:${l.result}`)).toEqual([
      'check_out:denied',
      'arrival:success',
      'check_out:success',
      'check_out:denied',
      'release:denied',
      'check_in:success',
      'arrival:denied',
    ]);

    // The dashboard counts the student back on campus, not out.
    const dashboard = await get('/api/school/dashboard', school.security);
    expect(dashboard.body).toMatchObject({ onCampus: 1, checkedOut: 0, arrivedToday: 1, releasedToday: 0 });
  });

  it('supports face check-out and face return with single-use proofs', async () => {
    await enableFace();
    const child = await enrolledChild();
    await grantConsent(child.id);
    expect((await enrol(child.id, vector(0))).status).toBe(201);
    expect((await post(`/api/school/gate/students/${child.id}/check-in`, school.security, {})).status).toBe(200);

    const onSite = await post('/api/school/gate/identify-face', school.security, { embedding: vector(0) });
    expect(onSite.body).toMatchObject({ kind: 'student', canCheckOut: true, canReturn: false, canRelease: false });
    const outToken = onSite.body.faceAuthorizations.checkOut as string;
    expect(outToken).toEqual(expect.any(String));
    expect(onSite.body.faceAuthorizations.checkIn).toBeUndefined();

    const bogus = await post(`/api/school/gate/students/${child.id}/check-out`, school.security, { method: 'face', faceAuthorization: 'y'.repeat(43) });
    expect(bogus.status).toBe(403);
    expect(bogus.body.error.code).toBe('INVALID_FACE_AUTHORIZATION');

    const out = await post(`/api/school/gate/students/${child.id}/check-out`, school.security, { method: 'face', faceAuthorization: outToken });
    expect(out.status).toBe(200);
    const replay = await post(`/api/school/gate/students/${child.id}/check-out`, school.security, { method: 'face', faceAuthorization: outToken });
    expect(replay.status).toBe(403);

    const away = await post('/api/school/gate/identify-face', school.security, { embedding: vector(0) });
    expect(away.body).toMatchObject({ kind: 'student', canCheckOut: false, canReturn: true });
    const backToken = away.body.faceAuthorizations.checkIn as string;
    expect(backToken).toEqual(expect.any(String));
    const back = await post(`/api/school/gate/students/${child.id}/check-in`, school.security, { method: 'face', faceAuthorization: backToken });
    expect(back.status).toBe(200);
    expect(back.body.student.today).toMatchObject({ onCampus: true });

    const logs = await prisma.schoolGateLog.findMany({ where: { studentId: child.id, result: 'success' }, orderBy: { id: 'asc' } });
    expect(logs.map((l) => `${l.action}:${l.method}`)).toEqual(['arrival:code', 'check_out:face', 'check_in:face']);
  });
});
