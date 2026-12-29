import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/lib/prisma.js';
import { consumeFaceAuthorization } from '../src/modules/schools/biometric.service.js';
import { hashPassword } from '../src/modules/auth/password.js';
import { resetDatabase } from './helpers.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
let ids: { org: number; officer: number; otherOfficer: number; student: number; pass: number };

beforeEach(async () => {
  await resetDatabase();
  const passwordHash = await hashPassword('correct horse battery staple');
  const admin = await prisma.user.create({ data: { fullName: 'Admin', email: 'admin@bio.test', passwordHash } });
  const officer = await prisma.user.create({ data: { fullName: 'Officer', email: 'officer@bio.test', passwordHash } });
  const otherOfficer = await prisma.user.create({ data: { fullName: 'Other', email: 'other@bio.test', passwordHash } });
  const parent = await prisma.user.create({ data: { fullName: 'Parent', email: 'parent@bio.test', passwordHash } });
  const org = await prisma.organization.create({ data: { type: 'school', name: 'Bio School', schoolType: 'primary', status: 'active', createdById: admin.id } });
  const schoolClass = await prisma.schoolClass.create({ data: { organizationId: org.id, name: 'One' } });
  const parentMember = await prisma.membership.create({ data: { userId: parent.id, organizationId: org.id, role: 'parent', status: 'active' } });
  await prisma.membership.create({ data: { userId: officer.id, organizationId: org.id, role: 'school_security', status: 'active' } });
  await prisma.membership.create({ data: { userId: otherOfficer.id, organizationId: org.id, role: 'school_security', status: 'active' } });
  const student = await prisma.student.create({ data: { organizationId: org.id, code: '1234567', fullName: 'Student', classId: schoolClass.id, parentMembershipId: parentMember.id, status: 'active' } });
  const pass = await prisma.pickupPass.create({ data: { organizationId: org.id, code: '7654321', studentId: student.id, createdById: parent.id, parentMembershipId: parentMember.id, collectorName: 'Collector', collectorPhone: '+2348031234567', relationship: 'uncle', validFrom: new Date(Date.now() - 1000), validTo: new Date(Date.now() + 3600000) } });
  ids = { org: org.id, officer: officer.id, otherOfficer: otherOfficer.id, student: student.id, pass: pass.id };
});

afterAll(() => prisma.$disconnect());

function auth(userId: number) { return { userId, sessionId: 'test', isSuperAdmin: false, scope: { membershipId: 1, organizationId: ids.org, organizationType: 'school' as const, role: 'school_security' as const } }; }
const scope = () => auth(ids.officer).scope!;

async function issue(token: string, overrides: Record<string, unknown> = {}) {
  await prisma.faceGateAuthorization.create({ data: { id: hash(token), organizationId: ids.org, officerId: ids.officer, studentId: ids.student, pickupPassId: ids.pass, action: 'release', expiresAt: new Date(Date.now() + 60_000), ...overrides } });
}

describe('one-time face gate authorization', () => {
  it('consumes a matching authorization exactly once', async () => {
    const token = randomBytes(32).toString('base64url'); await issue(token);
    await expect(consumeFaceAuthorization(auth(ids.officer), scope(), token, 'release', ids.student, ids.pass)).resolves.toBeUndefined();
    await expect(consumeFaceAuthorization(auth(ids.officer), scope(), token, 'release', ids.student, ids.pass)).rejects.toMatchObject({ code: 'INVALID_FACE_AUTHORIZATION' });
  });
  it('rejects expired, wrong-officer, and wrong-subject authorizations', async () => {
    const expired = randomBytes(32).toString('base64url'); await issue(expired, { expiresAt: new Date(Date.now() - 1) });
    await expect(consumeFaceAuthorization(auth(ids.officer), scope(), expired, 'release', ids.student, ids.pass)).rejects.toMatchObject({ code: 'INVALID_FACE_AUTHORIZATION' });
    const token = randomBytes(32).toString('base64url'); await issue(token);
    await expect(consumeFaceAuthorization(auth(ids.otherOfficer), scope(), token, 'release', ids.student, ids.pass)).rejects.toMatchObject({ code: 'INVALID_FACE_AUTHORIZATION' });
    await expect(consumeFaceAuthorization(auth(ids.officer), scope(), token, 'release', ids.student + 99, ids.pass)).rejects.toMatchObject({ code: 'INVALID_FACE_AUTHORIZATION' });
    await expect(consumeFaceAuthorization(auth(ids.officer), scope(), token, 'check_in', ids.student, ids.pass)).rejects.toMatchObject({ code: 'INVALID_FACE_AUTHORIZATION' });
  });
});
