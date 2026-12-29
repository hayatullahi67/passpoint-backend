import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { localDate } from '../src/lib/codes.js';
import { prisma } from '../src/lib/prisma.js';
import { hashPassword } from '../src/modules/auth/password.js';
import { resetDatabase } from './helpers.js';

const app = createApp();
const PASSWORD = 'correct horse battery';
const HOUR = 60 * 60 * 1000;
const TODAY = localDate();

let passwordHash: string;

interface School {
  organizationId: number;
  primary1: number;
  primary2: number;
  admin: string;
  teacher: string;
  teacherMembershipId: number;
  parent: string;
  parentMembershipId: number;
  security: string;
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const get = (path: string, token: string) => request(app).get(path).set(bearer(token));
const post = (path: string, token: string, body: object = {}) => request(app).post(path).set(bearer(token)).send(body);
const patch = (path: string, token: string, body: object = {}) => request(app).patch(path).set(bearer(token)).send(body);

async function signIn(email: string, password = PASSWORD): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ identifier: email, password });
  expect(res.status).toBe(200);
  expect(res.body.activeMembership).not.toBeNull();
  return res.body.accessToken;
}

/** An active school with two classes, an admin, a Primary 1 teacher, a parent and a security officer. */
async function seedSchool(tag: string, name: string): Promise<School> {
  const person = (fullName: string, role: string, phone?: string) =>
    prisma.user.create({ data: { fullName, email: `${role}@${tag}.test`, passwordHash, phone: phone ?? null } });

  const adminUser = await person(`Admin ${tag}`, 'admin');
  const organization = await prisma.organization.create({
    data: { type: 'school', name, schoolType: 'primary', address: 'Ikeja', status: 'active', createdById: adminUser.id },
  });
  const organizationId = organization.id;
  const primary1 = await prisma.schoolClass.create({ data: { organizationId, name: 'Primary 1' } });
  const primary2 = await prisma.schoolClass.create({ data: { organizationId, name: 'Primary 2' } });

  const teacherUser = await person(`Teacher ${tag}`, 'teacher');
  const parentUser = await person(`Parent ${tag}`, 'parent', tag === 'apex' ? '+2348031112222' : undefined);
  const securityUser = await person(`Officer ${tag}`, 'security');

  const member = (userId: number, role: 'school_admin' | 'teacher' | 'parent' | 'school_security', extra: object = {}) =>
    prisma.membership.create({ data: { userId, organizationId, role, status: 'active', ...extra } });
  await member(adminUser.id, 'school_admin');
  const teacher = await member(teacherUser.id, 'teacher', { classId: primary1.id });
  const parent = await member(parentUser.id, 'parent');
  await member(securityUser.id, 'school_security');

  return {
    organizationId,
    primary1: primary1.id,
    primary2: primary2.id,
    admin: await signIn(`admin@${tag}.test`),
    teacher: await signIn(`teacher@${tag}.test`),
    teacherMembershipId: teacher.id,
    parent: await signIn(`parent@${tag}.test`),
    parentMembershipId: parent.id,
    security: await signIn(`security@${tag}.test`),
  };
}

interface Child {
  id: number;
  code: string;
  status: string;
}

/** A parent enrols a child and the admin approves it. */
async function enrolled(s: School, body: object = {}): Promise<Child> {
  const res = await post('/api/school/students', s.parent, { fullName: 'David Oladimeji', classId: s.primary1, ...body });
  expect(res.status).toBe(201);
  const approved = await patch(`/api/school-admin/students/${res.body.student.id}/status`, s.admin, { status: 'active' });
  expect(approved.status).toBe(200);
  return approved.body.student;
}

const openWindow = () => ({
  validFrom: new Date(Date.now() - HOUR).toISOString(),
  validTo: new Date(Date.now() + 3 * HOUR).toISOString(),
});

async function pickupPass(s: School, studentId: number, body: object = {}) {
  const res = await post('/api/school/pickup-passes', s.parent, {
    studentId,
    collectorName: 'Uncle John Doe',
    collectorPhone: '+234 803 999 1111',
    relationship: 'uncle',
    ...openWindow(),
    ...body,
  });
  expect(res.status).toBe(201);
  return res.body.pickupPass as { id: number; code: string; status: string };
}

let school: School;

beforeEach(async () => {
  passwordHash ??= await hashPassword(PASSWORD);
  await resetDatabase();
  school = await seedSchool('apex', 'Apex Academy');
});

afterAll(() => prisma.$disconnect());

describe('students', () => {
  it('lets a parent enrol a child, who waits for the school admin', async () => {
    const res = await post('/api/school/students', school.parent, {
      fullName: '  David Oladimeji ',
      classId: school.primary1,
      releaseMode: 'school_bus',
    });
    expect(res.status).toBe(201);
    expect(res.body.student).toMatchObject({
      fullName: 'David Oladimeji',
      status: 'pending',
      releaseMode: 'school_bus',
      class: { id: school.primary1, name: 'Primary 1' },
      parent: { membershipId: school.parentMembershipId, fullName: 'Parent apex', phone: '+2348031112222' },
      today: { status: 'not_marked', onCampus: false },
    });
    expect(res.body.student.code).toMatch(/^[1-9][0-9]{6}$/);
    const studentId: number = res.body.student.id;

    // Not approved yet: the teacher does not see the child and no pickup pass can be made.
    expect((await get('/api/school/students', school.teacher)).body.students).toEqual([]);
    const early = await post('/api/school/pickup-passes', school.parent, {
      studentId,
      collectorName: 'Uncle John',
      collectorPhone: '+2348039991111',
      relationship: 'uncle',
      ...openWindow(),
    });
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe('STUDENT_NOT_ACTIVE');

    expect((await get('/api/school/students?status=pending', school.admin)).body.students).toHaveLength(1);
    const approved = await patch(`/api/school-admin/students/${studentId}/status`, school.admin, { status: 'active' });
    expect(approved.body.student.status).toBe('active');
    expect((await get('/api/school/students', school.teacher)).body.students.map((s: Child) => s.id)).toEqual([studentId]);

    // Only the admin approves.
    expect((await patch(`/api/school-admin/students/${studentId}/status`, school.parent, { status: 'active' })).status).toBe(403);
    expect((await patch(`/api/school-admin/students/${studentId}/status`, school.teacher, { status: 'active' })).status).toBe(403);
  });

  it('validates enrolment and keeps classes within the school', async () => {
    const other = await seedSchool('brook', 'Brookside School');
    const send = (body: object) => post('/api/school/students', school.parent, { fullName: 'David', classId: school.primary1, ...body });

    expect((await send({ classId: other.primary1 })).body.error.code).toBe('CLASS_NOT_IN_SCHOOL');
    expect((await send({ releaseMode: 'walk' })).body.error.code).toBe('VALIDATION_ERROR');
    // A parent cannot approve their own child or attach them to another parent.
    expect((await send({ status: 'active' })).body.error.code).toBe('VALIDATION_ERROR');
    expect((await send({ parentMembershipId: other.parentMembershipId })).body.error.code).toBe('VALIDATION_ERROR');
    expect((await post('/api/school/students', school.teacher, { fullName: 'X Y', classId: school.primary1 })).status).toBe(403);
    expect((await post('/api/school/students', school.security, { fullName: 'X Y', classId: school.primary1 })).status).toBe(403);
    expect(await prisma.student.count()).toBe(0);

    // An omitted or blank name defaults to "Student <code>".
    const unnamed = await send({ fullName: '' });
    expect(unnamed.status).toBe(201);
    expect(unnamed.body.student.fullName).toBe(`Student ${unnamed.body.student.code}`);
    await prisma.student.delete({ where: { id: unnamed.body.student.id } });

    // The admin adds a student directly: active at once, optionally linked to a parent of this school.
    const foreignParent = await post('/api/school/students', school.admin, {
      fullName: 'Esther Paul',
      classId: school.primary2,
      parentMembershipId: other.parentMembershipId,
    });
    expect(foreignParent.body.error.code).toBe('PARENT_NOT_IN_SCHOOL');

    const direct = await post('/api/school/students', school.admin, {
      fullName: 'Esther Paul',
      classId: school.primary2,
      parentMembershipId: school.parentMembershipId,
    });
    expect(direct.status).toBe(201);
    expect(direct.body.student).toMatchObject({ status: 'active', class: { name: 'Primary 2' }, parent: { fullName: 'Parent apex' } });
  });

  it('shows each role only the students it should see', async () => {
    const other = await seedSchool('brook', 'Brookside School');
    const david = await enrolled(school, { fullName: 'David Oladimeji' });
    const sarah = await enrolled(school, { fullName: 'Sarah Oladimeji', classId: school.primary2 });
    const someoneElse = await post('/api/school/students', school.admin, { fullName: 'Michael Benson', classId: school.primary1 });
    const foreign = await enrolled(other, { fullName: 'Foreign Child' });

    const names = async (token: string, query = '') =>
      (await get(`/api/school/students${query}`, token)).body.students.map((s: { fullName: string }) => s.fullName);

    // Parent: only their own children. Teacher: only their class. Admin and security: the school.
    expect(await names(school.parent)).toEqual(['David Oladimeji', 'Sarah Oladimeji']);
    expect(await names(school.teacher)).toEqual(['David Oladimeji', 'Michael Benson']);
    expect(await names(school.admin)).toEqual(['David Oladimeji', 'Michael Benson', 'Sarah Oladimeji']);
    expect(await names(school.security)).toEqual(['David Oladimeji', 'Michael Benson', 'Sarah Oladimeji']);
    expect(await names(other.admin)).toEqual(['Foreign Child']);
    expect(await names(school.admin, `?classId=${school.primary2}`)).toEqual(['Sarah Oladimeji']);
    expect(await names(school.admin, '?search=benson')).toEqual(['Michael Benson']);
    expect(await names(school.admin, `?search=${david.code.toLowerCase()}`)).toEqual(['David Oladimeji']);

    expect((await get(`/api/school/students/${sarah.id}`, school.teacher)).status).toBe(404);
    expect((await get(`/api/school/students/${someoneElse.body.student.id}`, school.parent)).status).toBe(404);
    expect((await get(`/api/school/students/${foreign.id}`, school.admin)).status).toBe(404);
    expect((await get(`/api/school/students/${david.id}`, other.parent)).status).toBe(404);
  });

  it('lets a parent change only the release mode, and the admin the rest', async () => {
    const child = await enrolled(school);

    const mode = await patch(`/api/school/students/${child.id}`, school.parent, { releaseMode: 'self_release' });
    expect(mode.body.student.releaseMode).toBe('self_release');
    expect((await patch(`/api/school/students/${child.id}`, school.parent, { classId: school.primary2 })).status).toBe(400);
    expect((await patch(`/api/school/students/${child.id}`, school.parent, { fullName: 'New Name' })).status).toBe(400);
    expect((await patch(`/api/school/students/${child.id}`, school.teacher, { releaseMode: 'school_bus' })).status).toBe(403);

    const moved = await patch(`/api/school/students/${child.id}`, school.admin, { classId: school.primary2, fullName: 'David O. Oladimeji' });
    expect(moved.body.student).toMatchObject({ fullName: 'David O. Oladimeji', class: { name: 'Primary 2' }, releaseMode: 'self_release' });
  });
});

describe('attendance', () => {
  it('lets a teacher mark their own class and nobody else\'s', async () => {
    const david = await enrolled(school, { fullName: 'David Oladimeji' });
    const michael = (await post('/api/school/students', school.admin, { fullName: 'Michael Benson', classId: school.primary1 })).body.student;
    const sarah = await enrolled(school, { fullName: 'Sarah Oladimeji', classId: school.primary2 });

    const marked = await post('/api/school/attendance', school.teacher, {
      records: [
        { studentId: david.id, status: 'present' },
        { studentId: michael.id, status: 'absent' },
      ],
    });
    expect(marked.status).toBe(200);
    expect(marked.body).toEqual({ date: TODAY, marked: 2 });

    // A child in another class: the whole request is refused, nothing is half-saved.
    const outside = await post('/api/school/attendance', school.teacher, {
      records: [
        { studentId: david.id, status: 'late' },
        { studentId: sarah.id, status: 'present' },
      ],
    });
    expect(outside.status).toBe(403);
    expect(outside.body.error.code).toBe('STUDENT_NOT_IN_YOUR_CLASS');

    const roster = await get('/api/school/attendance', school.teacher);
    expect(roster.body.class).toEqual({ id: school.primary1, name: 'Primary 1' });
    expect(roster.body.summary).toEqual({ students: 2, present: 1, late: 0, absent: 1, notMarked: 0 });
    expect(roster.body.roster.map((r: { fullName: string; status: string }) => [r.fullName, r.status])).toEqual([
      ['David Oladimeji', 'present'],
      ['Michael Benson', 'absent'],
    ]);

    // Marking again corrects the day rather than adding a second row.
    await post('/api/school/attendance', school.teacher, { records: [{ studentId: michael.id, status: 'late' }] });
    expect(await prisma.attendance.count()).toBe(2);
    expect((await get('/api/school/attendance', school.teacher)).body.summary).toMatchObject({ present: 1, late: 1, absent: 0 });

    expect((await get(`/api/school/attendance?classId=${school.primary2}`, school.teacher)).status).toBe(403);
    const adminRoster = await get(`/api/school/attendance?classId=${school.primary2}`, school.admin);
    expect(adminRoster.body.summary).toEqual({ students: 1, present: 0, late: 0, absent: 0, notMarked: 1 });
    expect((await get('/api/school/attendance', school.admin)).body.error.code).toBe('CLASS_REQUIRED');

    expect((await post('/api/school/attendance', school.parent, { records: [{ studentId: david.id, status: 'present' }] })).status).toBe(403);
    expect((await post('/api/school/attendance', school.security, { records: [{ studentId: david.id, status: 'present' }] })).status).toBe(403);
    expect((await post('/api/school/attendance', school.teacher, { records: [{ studentId: david.id, status: 'sick' }] })).status).toBe(400);
    expect((await post('/api/school/attendance', school.teacher, { records: [] })).status).toBe(400);
  });

  it('gives a parent their child\'s history, and nobody else\'s child', async () => {
    const other = await seedSchool('brook', 'Brookside School');
    const child = await enrolled(school);
    await prisma.attendance.createMany({
      data: [
        { organizationId: school.organizationId, studentId: child.id, date: '2026-10-01', status: 'present' },
        { organizationId: school.organizationId, studentId: child.id, date: '2026-10-02', status: 'absent' },
        { organizationId: school.organizationId, studentId: child.id, date: '2026-10-05', status: 'late' },
      ],
    });

    const history = await get(`/api/school/students/${child.id}/attendance?from=2026-10-01&to=2026-10-31`, school.parent);
    expect(history.status).toBe(200);
    expect(history.body.summary).toEqual({ present: 1, late: 1, absent: 1 });
    expect(history.body.records.map((r: { date: string; status: string }) => [r.date, r.status])).toEqual([
      ['2026-10-05', 'late'],
      ['2026-10-02', 'absent'],
      ['2026-10-01', 'present'],
    ]);
    expect((await get(`/api/school/students/${child.id}/attendance?from=2026-10-02&to=2026-10-02`, school.parent)).body.records).toHaveLength(1);
    expect((await get(`/api/school/students/${child.id}/attendance?from=2026-10-09&to=2026-10-01`, school.parent)).status).toBe(400);
    expect((await get(`/api/school/students/${child.id}/attendance?from=yesterday`, school.parent)).status).toBe(400);

    expect((await get(`/api/school/students/${child.id}/attendance`, school.teacher)).status).toBe(200);
    expect((await get(`/api/school/students/${child.id}/attendance`, other.parent)).status).toBe(404);
    expect((await get(`/api/school/students/${child.id}/attendance`, other.admin)).status).toBe(404);
  });
});

describe('pickup passes', () => {
  it('lets a parent authorise a collector for their own child inside a time window', async () => {
    const other = await seedSchool('brook', 'Brookside School');
    const child = await enrolled(school);
    const notMine = (await post('/api/school/students', school.admin, { fullName: 'Michael Benson', classId: school.primary1 })).body.student;
    const foreign = await enrolled(other);
    const body = { studentId: child.id, collectorName: 'Uncle John Doe', collectorPhone: '0803 999 1111', relationship: 'uncle', ...openWindow() };
    const send = (extra: object) => post('/api/school/pickup-passes', school.parent, { ...body, ...extra });

    expect((await send({ studentId: notMine.id })).status).toBe(404);
    expect((await send({ studentId: foreign.id })).status).toBe(404);
    expect((await send({ relationship: 'stranger' })).body.error.details.fields.relationship).toBe('Select the relationship.');
    expect((await send({ collectorPhone: 'abc' })).status).toBe(400);
    expect((await send({ collectorName: '' })).status).toBe(400);
    const past = await send({ validFrom: new Date(Date.now() - 5 * HOUR).toISOString(), validTo: new Date(Date.now() - HOUR).toISOString() });
    expect(past.body.error.code).toBe('INVALID_TIME_WINDOW');
    expect((await post('/api/school/pickup-passes', school.admin, body)).status).toBe(403);
    expect((await post('/api/school/pickup-passes', school.teacher, body)).status).toBe(403);
    expect(await prisma.pickupPass.count()).toBe(0);

    const created = await send({ notes: 'He will come in a blue Camry.' });
    expect(created.status).toBe(201);
    expect(created.body.pickupPass).toMatchObject({
      status: 'active',
      student: { id: child.id, fullName: 'David Oladimeji', class: { name: 'Primary 1' } },
      parent: { fullName: 'Parent apex' },
      collectorName: 'Uncle John Doe',
      collectorPhone: '08039991111',
      relationship: 'uncle',
      notes: 'He will come in a blue Camry.',
      releasedBy: null,
    });
    expect(created.body.pickupPass.code).toMatch(/^[1-9][0-9]{6}$/);
    const passId: number = created.body.pickupPass.id;

    // Parent sees their own; admin and security the school's; a teacher none; another school nothing.
    expect((await get('/api/school/pickup-passes', school.parent)).body.total).toBe(1);
    expect((await get('/api/school/pickup-passes?status=active', school.security)).body.total).toBe(1);
    expect((await get('/api/school/pickup-passes', school.admin)).body.total).toBe(1);
    expect((await get('/api/school/pickup-passes', school.teacher)).status).toBe(403);
    expect((await get('/api/school/pickup-passes', other.parent)).body.total).toBe(0);
    expect((await get('/api/school/pickup-passes', other.admin)).body.total).toBe(0);

    expect((await post(`/api/school/pickup-passes/${passId}/revoke`, other.parent)).status).toBe(404);
    expect((await post(`/api/school/pickup-passes/${passId}/revoke`, school.security)).status).toBe(403);
    const revoked = await post(`/api/school/pickup-passes/${passId}/revoke`, school.parent);
    expect(revoked.body.pickupPass.status).toBe('revoked');
    expect((await post(`/api/school/pickup-passes/${passId}/revoke`, school.parent)).status).toBe(409);
    expect((await post('/api/school/gate/lookup', school.security, { code: created.body.pickupPass.code })).body.verdict).toBe('revoked');
  });
});

describe('the school gate', () => {
  it('checks a student in once, then releases them to an authorised collector', async () => {
    const child = await enrolled(school);
    const pass = await pickupPass(school, child.id);

    const arriving = await post('/api/school/gate/lookup', school.security, { code: child.code.toLowerCase() });
    expect(arriving.body).toMatchObject({ kind: 'student', verdict: 'valid', canCheckIn: true, canRelease: false, student: { id: child.id } });

    const checkedIn = await post(`/api/school/gate/students/${child.id}/check-in`, school.security);
    expect(checkedIn.status).toBe(200);
    expect(checkedIn.body.message).toBe('David Oladimeji has been checked in.');
    expect(checkedIn.body.student.today).toMatchObject({ status: 'present', onCampus: true });
    expect(checkedIn.body.student.today.checkInAt).not.toBeNull();

    const twice = await post(`/api/school/gate/students/${child.id}/check-in`, school.security);
    expect(twice.status).toBe(409);
    expect(twice.body.error.code).toBe('ALREADY_CHECKED_IN');

    // This child may not leave for the day without a pickup pass, but may step out and return.
    const card = await post('/api/school/gate/lookup', school.security, { code: child.code });
    expect(card.body).toMatchObject({ verdict: 'valid', canCheckIn: false, canCheckOut: true, canReturn: false, canRelease: false });
    const alone = await post(`/api/school/gate/students/${child.id}/release`, school.security);
    expect(alone.status).toBe(409);
    expect(alone.body.error).toMatchObject({ code: 'RELEASE_NOT_ALLOWED', details: { verdict: 'pickup_pass_required' } });

    const collector = await post('/api/school/gate/lookup', school.security, { code: pass.code });
    expect(collector.body).toMatchObject({
      kind: 'pickup_pass',
      verdict: 'valid',
      canRelease: true,
      student: { id: child.id, fullName: 'David Oladimeji' },
      pickupPass: { id: pass.id, collectorName: 'Uncle John Doe', relationship: 'uncle' },
    });

    const released = await post(`/api/school/gate/students/${child.id}/release`, school.security, { pickupPassId: pass.id });
    expect(released.status).toBe(200);
    expect(released.body.message).toBe('David Oladimeji has been released to Uncle John Doe.');
    expect(released.body.releaseType).toBe('pickup_pass');
    expect(released.body.student.today).toMatchObject({ onCampus: false, releaseType: 'pickup_pass' });

    // The pass is spent and the child cannot be released a second time today.
    expect((await get('/api/school/pickup-passes?status=used', school.parent)).body.pickupPasses[0]).toMatchObject({
      id: pass.id,
      releasedBy: { fullName: 'Officer apex' },
    });
    expect((await post('/api/school/gate/lookup', school.security, { code: pass.code })).body.verdict).toBe('already_used');
    const second = await pickupPass(school, child.id, { collectorName: 'Aunt Mary' });
    const again = await post(`/api/school/gate/students/${child.id}/release`, school.security, { pickupPassId: second.id });
    expect(again.status).toBe(409);
    expect(again.body.error.details.verdict).toBe('already_released');
    // The refused attempt did not use up the second pass.
    expect((await get('/api/school/pickup-passes?status=active', school.parent)).body.total).toBe(1);
  });

  it('lets a self-release or school-bus student leave without a pass, but not a pickup-only student', async () => {
    const walker = await enrolled(school, { fullName: 'Walker', releaseMode: 'self_release' });
    const rider = await enrolled(school, { fullName: 'Rider', releaseMode: 'school_bus' });

    // Not on campus yet, so there is nobody to release.
    const notHere = await post('/api/school/gate/lookup', school.security, { code: walker.code });
    expect(notHere.body).toMatchObject({ canCheckIn: true, canRelease: false });

    await post(`/api/school/gate/students/${walker.id}/check-in`, school.security);
    // The teacher marks the rider present without a gate scan.
    await post('/api/school/attendance', school.teacher, { records: [{ studentId: rider.id, status: 'present' }] });

    const leaving = await post('/api/school/gate/lookup', school.security, { code: walker.code });
    expect(leaving.body).toMatchObject({ verdict: 'valid', canCheckIn: false, canRelease: true });
    const out = await post(`/api/school/gate/students/${walker.id}/release`, school.security);
    expect(out.status).toBe(200);
    expect(out.body.releaseType).toBe('self_release');
    expect(out.body.message).toBe('Walker has been released.');

    const bus = await post(`/api/school/gate/students/${rider.id}/release`, school.security);
    expect(bus.body.releaseType).toBe('school_bus');

    expect((await post('/api/school/gate/lookup', school.security, { code: walker.code })).body.verdict).toBe('already_released');
    expect((await post(`/api/school/gate/students/${walker.id}/release`, school.security)).status).toBe(409);
  });

  it('refuses pickup passes outside their window, for absent students, and across students', async () => {
    const child = await enrolled(school);
    const sibling = await enrolled(school, { fullName: 'Sarah Oladimeji' });

    const future = await pickupPass(school, child.id, {
      validFrom: new Date(Date.now() + 2 * HOUR).toISOString(),
      validTo: new Date(Date.now() + 4 * HOUR).toISOString(),
    });
    expect((await post('/api/school/gate/lookup', school.security, { code: future.code })).body).toMatchObject({ verdict: 'not_yet_valid', canRelease: false });
    const early = await post(`/api/school/gate/students/${child.id}/release`, school.security, { pickupPassId: future.id });
    expect(early.body.error.details.verdict).toBe('not_yet_valid');

    const old = await pickupPass(school, child.id);
    await prisma.pickupPass.update({ where: { id: old.id }, data: { validFrom: new Date(Date.now() - 5 * HOUR), validTo: new Date(Date.now() - HOUR) } });
    const late = await post('/api/school/gate/lookup', school.security, { code: old.code });
    expect(late.body).toMatchObject({ verdict: 'expired', canRelease: false, pickupPass: { status: 'expired' } });
    expect((await post(`/api/school/gate/students/${child.id}/release`, school.security, { pickupPassId: old.id })).status).toBe(409);

    // A pass for one child cannot release another.
    const good = await pickupPass(school, child.id);
    const wrongChild = await post(`/api/school/gate/students/${sibling.id}/release`, school.security, { pickupPassId: good.id });
    expect(wrongChild.status).toBe(404);

    // A child marked absent is not on campus to collect.
    await post('/api/school/attendance', school.teacher, { records: [{ studentId: child.id, status: 'absent' }] });
    expect((await post('/api/school/gate/lookup', school.security, { code: good.code })).body.verdict).toBe('student_absent');
    const absent = await post(`/api/school/gate/students/${child.id}/release`, school.security, { pickupPassId: good.id });
    expect(absent.body.error.details.verdict).toBe('student_absent');

    expect(await prisma.pickupPass.count({ where: { status: 'used' } })).toBe(0);
    expect(await prisma.attendance.count({ where: { checkOutAt: { not: null } } })).toBe(0);
  });

  it('lets only one of several simultaneous releases through', async () => {
    const child = await enrolled(school);
    await post(`/api/school/gate/students/${child.id}/check-in`, school.security);
    const pass = await pickupPass(school, child.id);

    const results = await Promise.all([1, 2, 3].map(() =>
      post(`/api/school/gate/students/${child.id}/release`, school.security, { pickupPassId: pass.id }),
    ));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect(await prisma.schoolGateLog.count({ where: { studentId: child.id, action: 'release', result: 'success' } })).toBe(1);
  });

  it('treats another school\'s codes as unknown and keeps non-security staff off the gate', async () => {
    const other = await seedSchool('brook', 'Brookside School');
    const theirs = await enrolled(other);
    const theirPass = await pickupPass(other, theirs.id);
    const mine = await enrolled(school);

    for (const code of [theirs.code, theirPass.code, 'ZZZZZZ']) {
      const res = await post('/api/school/gate/lookup', school.security, { code });
      expect(res.body).toMatchObject({ kind: 'unknown', verdict: 'invalid', canCheckIn: false, canRelease: false, student: null });
    }
    expect((await post(`/api/school/gate/students/${theirs.id}/check-in`, school.security)).status).toBe(404);
    expect((await post(`/api/school/gate/students/${theirs.id}/release`, school.security, { pickupPassId: theirPass.id })).status).toBe(404);
    expect((await post(`/api/school/gate/pickup-passes/${theirPass.id}/deny`, school.security)).status).toBe(404);

    for (const token of [school.admin, school.teacher, school.parent]) {
      expect((await post('/api/school/gate/lookup', token, { code: mine.code })).status).toBe(403);
      expect((await post(`/api/school/gate/students/${mine.id}/check-in`, token)).status).toBe(403);
      expect((await post(`/api/school/gate/students/${mine.id}/release`, token)).status).toBe(403);
    }
    expect((await request(app).post('/api/school/gate/lookup').send({ code: mine.code })).status).toBe(401);

    // A student who is not approved, or was withdrawn, cannot be checked in.
    const pending = (await post('/api/school/students', school.parent, { fullName: 'Pending Child', classId: school.primary1 })).body.student;
    expect((await post('/api/school/gate/lookup', school.security, { code: pending.code })).body.verdict).toBe('student_not_active');
    expect((await post(`/api/school/gate/students/${pending.id}/check-in`, school.security)).status).toBe(409);
  });

  it('withdrawing a student cancels their unused pickup passes', async () => {
    const child = await enrolled(school);
    const pass = await pickupPass(school, child.id);
    await patch(`/api/school-admin/students/${child.id}/status`, school.admin, { status: 'withdrawn' });
    expect((await post('/api/school/gate/lookup', school.security, { code: pass.code })).body.verdict).toBe('revoked');
  });
});

describe('gate log and dashboard', () => {
  it('records arrivals, releases and refusals with the officer and the collector', async () => {
    const other = await seedSchool('brook', 'Brookside School');
    const child = await enrolled(school);
    const classmate = (await post('/api/school/students', school.admin, { fullName: 'Michael Benson', classId: school.primary1 })).body.student;
    const pass = await pickupPass(school, child.id);

    await post(`/api/school/gate/students/${child.id}/check-in`, school.security);
    await post(`/api/school/gate/students/${classmate.id}/check-in`, school.security);
    await post(`/api/school/gate/pickup-passes/${pass.id}/deny`, school.security, { reason: 'No ID card' });
    await post(`/api/school/gate/students/${child.id}/release`, school.security, { pickupPassId: pass.id });
    await post('/api/school/gate/lookup', school.security, { code: 'NOPE99' });

    const all = await get('/api/school/logs', school.admin);
    expect(all.body.total).toBe(5);
    expect(all.body.logs.map((l: { action: string; result: string; reason: string | null }) => [l.action, l.result, l.reason])).toEqual([
      ['arrival', 'denied', 'invalid'],
      ['release', 'success', null],
      ['release', 'denied', 'officer: No ID card'],
      ['arrival', 'success', null],
      ['arrival', 'success', null],
    ]);
    expect(all.body.logs[1]).toMatchObject({
      student: { fullName: 'David Oladimeji', class: 'Primary 1' },
      collector: { name: 'Uncle John Doe', relationship: 'uncle' },
      officer: { fullName: 'Officer apex' },
      code: pass.code,
    });

    const count = async (query: string, token = school.admin) => (await get(`/api/school/logs${query}`, token)).body.total;
    expect(await count('?action=release')).toBe(2);
    expect(await count('?result=denied')).toBe(2);
    expect(await count('?search=uncle')).toBe(2);
    expect(await count('?search=benson')).toBe(1);
    expect(await count(`?date=${TODAY}`)).toBe(5);
    expect(await count('?date=2020-01-01')).toBe(0);
    expect(await count('', school.security)).toBe(5);
    // The parent sees only their own child; the teacher their class; another school nothing.
    expect(await count('', school.parent)).toBe(3);
    expect(await count('', school.teacher)).toBe(4);
    expect(await count('', other.admin)).toBe(0);
  });

  it('gives each role its own counters from real data', async () => {
    const david = await enrolled(school, { fullName: 'David Oladimeji' });
    const sarah = await enrolled(school, { fullName: 'Sarah Oladimeji', classId: school.primary2, releaseMode: 'self_release' });
    const michael = (await post('/api/school/students', school.admin, { fullName: 'Michael Benson', classId: school.primary1 })).body.student;
    await post('/api/school/students', school.parent, { fullName: 'Waiting Child', classId: school.primary1 });
    await pickupPass(school, david.id);

    await post(`/api/school/gate/students/${david.id}/check-in`, school.security);
    await post(`/api/school/gate/students/${sarah.id}/check-in`, school.security);
    await post(`/api/school/gate/students/${sarah.id}/release`, school.security);
    await post('/api/school/attendance', school.teacher, { records: [{ studentId: michael.id, status: 'absent' }] });

    const admin = await get('/api/school/dashboard', school.admin);
    expect(admin.body).toEqual({
      role: 'school_admin',
      enrolledStudents: 3,
      presentToday: 2,
      lateToday: 0,
      absentToday: 1,
      notMarkedToday: 0,
      onCampus: 1,
      checkedOut: 0,
      releasedToday: 1,
      teachers: 1,
      parents: 1,
      security: 1,
      classes: 2,
      pendingApprovals: 1,
      pendingMembers: 0,
      pendingStudents: 1,
      pendingChangeRequests: 0,
      activePickupPasses: 1,
    });

    expect((await get('/api/school/dashboard', school.security)).body).toEqual({
      role: 'school_security',
      onCampus: 1,
      arrivedToday: 2,
      checkedOut: 0,
      releasedToday: 1,
      activePickupPasses: 1,
    });

    expect((await get('/api/school/dashboard', school.teacher)).body).toEqual({
      role: 'teacher',
      class: { id: school.primary1, name: 'Primary 1' },
      students: 2,
      present: 1,
      late: 0,
      absent: 1,
      notMarked: 0,
      onCampus: 1,
      checkedOut: 0,
      releasedToday: 0,
    });

    const parent = await get('/api/school/dashboard', school.parent);
    expect(parent.body).toMatchObject({ role: 'parent', pendingChildren: 1, activePickupPasses: 1 });
    expect(parent.body.children.map((c: { fullName: string; today: { status: string; onCampus: boolean } }) => [c.fullName, c.today.status, c.today.onCampus])).toEqual([
      ['David Oladimeji', 'present', true],
      ['Sarah Oladimeji', 'present', false],
    ]);
  });
});

describe('school admin: classes, staff and users', () => {
  it('lists classes with teachers, students and today\'s attendance, and manages them', async () => {
    const other = await seedSchool('brook', 'Brookside School');
    const child = await enrolled(school);
    await post(`/api/school/gate/students/${child.id}/check-in`, school.security);

    const classes = await get('/api/school-admin/classes', school.admin);
    expect(classes.body.classes).toEqual([
      {
        id: school.primary1,
        name: 'Primary 1',
        teacherCount: 1,
        teachers: [{ membershipId: school.teacherMembershipId, fullName: 'Teacher apex' }],
        studentCount: 1,
        today: { present: 1, absent: 0, notMarked: 0 },
      },
      { id: school.primary2, name: 'Primary 2', teacherCount: 0, teachers: [], studentCount: 0, today: { present: 0, absent: 0, notMarked: 0 } },
    ]);

    expect((await patch(`/api/school-admin/classes/${school.primary2}`, school.admin, { name: 'Primary 1' })).body.error.code).toBe('CLASS_EXISTS');
    expect((await patch(`/api/school-admin/classes/${school.primary2}`, school.admin, { name: 'Primary Two' })).body.class.name).toBe('Primary Two');
    expect((await patch(`/api/school-admin/classes/${school.primary2}`, other.admin, { name: 'Hijacked' })).status).toBe(404);

    // A class with students in it cannot be removed.
    await patch(`/api/school-admin/teachers/${school.teacherMembershipId}`, school.admin, { classId: school.primary2 });
    const inUse = await request(app).delete(`/api/school-admin/classes/${school.primary1}`).set(bearer(school.admin));
    expect(inUse.status).toBe(409);
    expect(inUse.body.error.message).toBe('Students are enrolled in this class, so it cannot be removed.');
  });

  it('assigns a teacher to a class within the school only', async () => {
    const other = await seedSchool('brook', 'Brookside School');
    const moved = await patch(`/api/school-admin/teachers/${school.teacherMembershipId}`, school.admin, { classId: school.primary2 });
    expect(moved.status).toBe(200);
    expect(moved.body.member).toMatchObject({ role: 'teacher', roleLabel: 'Teacher', class: { name: 'Primary 2' } });

    expect((await patch(`/api/school-admin/teachers/${school.teacherMembershipId}`, school.admin, { classId: other.primary1 })).body.error.code).toBe('CLASS_NOT_IN_SCHOOL');
    expect((await patch(`/api/school-admin/teachers/${school.teacherMembershipId}`, other.admin, { classId: other.primary1 })).status).toBe(404);
    expect((await patch(`/api/school-admin/teachers/${school.parentMembershipId}`, school.admin, { classId: school.primary1 })).status).toBe(404);
    expect((await patch(`/api/school-admin/teachers/${school.teacherMembershipId}`, school.teacher, { classId: school.primary1 })).status).toBe(403);

    // The teacher now works with the new class.
    expect((await get('/api/school/attendance', school.teacher)).body.class.name).toBe('Primary 2');
  });

  it('creates teachers, parents and security with a password, active at once', async () => {
    const other = await seedSchool('brook', 'Brookside School');
    const base = { fullName: 'Stella Adams', email: 'Stella@Example.test', password: 'starter passphrase 1' };

    expect((await post('/api/school-admin/users', school.admin, { ...base, role: 'teacher' })).body.error.details.fields.classId).toBe('Select the class.');
    expect((await post('/api/school-admin/users', school.admin, { ...base, role: 'teacher', classId: other.primary1 })).body.error.code).toBe('CLASS_NOT_IN_SCHOOL');
    expect((await post('/api/school-admin/users', school.admin, { ...base, role: 'teacher', classId: school.primary2, password: 'password123' })).body.error.code).toBe('WEAK_PASSWORD');
    expect((await post('/api/school-admin/users', school.admin, { ...base, role: 'school_admin' })).body.error.code).toBe('VALIDATION_ERROR');
    expect((await post('/api/school-admin/users', school.admin, { ...base, role: 'parent', email: 'parent@apex.test' })).body.error.code).toBe('EMAIL_IN_USE');
    expect((await post('/api/school-admin/users', school.teacher, { ...base, role: 'parent' })).status).toBe(403);
    expect(await prisma.user.count({ where: { email: 'stella@example.test' } })).toBe(0);

    const teacher = await post('/api/school-admin/users', school.admin, { ...base, role: 'teacher', classId: school.primary2 });
    expect(teacher.status).toBe(201);
    expect(teacher.body.member).toMatchObject({ role: 'teacher', status: 'active', class: { name: 'Primary 2' }, user: { email: 'stella@example.test' } });
    expect(JSON.stringify(teacher.body)).not.toContain('starter passphrase');

    const session = await request(app).post('/api/auth/login').send({ identifier: 'stella@example.test', password: 'starter passphrase 1' });
    expect(session.body.user.mustChangePassword).toBe(true);
    expect(session.body.activeMembership).toMatchObject({ role: 'teacher', canEnter: true, class: { name: 'Primary 2' } });
    // Nothing works until the teacher has chosen their own password.
    expect((await get('/api/school/attendance', session.body.accessToken)).body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    const chosen = await post('/api/profile/change-password', session.body.accessToken, { currentPassword: 'starter passphrase 1', newPassword: 'my own class passphrase' });
    expect(chosen.status).toBe(200);
    expect((await get('/api/school/attendance', session.body.accessToken)).body.class.name).toBe('Primary 2');

    const parent = await post('/api/school-admin/users', school.admin, { fullName: 'Tunde Cole', email: 'tunde@example.test', password: 'starter passphrase 2', role: 'parent' });
    expect(parent.body.member).toMatchObject({ role: 'parent', childrenCount: 0 });
    const officer = await post('/api/school-admin/users', school.admin, {
      fullName: 'Officer David',
      email: 'david@example.test',
      password: 'starter passphrase 3',
      role: 'school_security',
      assignedGate: 'Main Gate',
    });
    expect(officer.body.member).toMatchObject({ role: 'school_security', assignedGate: 'Main Gate' });

    const names = async (query = '') =>
      (await get(`/api/school-admin/members${query}`, school.admin)).body.members.map((m: { user: { fullName: string } }) => m.user.fullName).sort();
    expect(await names()).toEqual(['Officer David', 'Officer apex', 'Parent apex', 'Stella Adams', 'Teacher apex', 'Tunde Cole']);
    expect(await names('?role=teacher')).toEqual(['Stella Adams', 'Teacher apex']);
    expect(await names(`?classId=${school.primary2}`)).toEqual(['Stella Adams']);
    expect(await names('?search=tunde')).toEqual(['Tunde Cole']);
    expect(await names('?role=parent')).toEqual(['Parent apex', 'Tunde Cole']);
    expect((await get('/api/school-admin/members', school.teacher)).status).toBe(403);
  });
});

describe('alerts', () => {
  it('lets the admin and teachers alert the school, and everyone in it read them', async () => {
    const other = await seedSchool('brook', 'Brookside School');

    expect((await post('/api/school/notices', school.parent, { message: 'Hello' })).status).toBe(403);
    expect((await post('/api/school/notices', school.security, { message: 'Hello' })).status).toBe(403);
    expect((await post('/api/school/notices', school.admin, { category: 'gossip', message: 'Hello' })).status).toBe(400);

    const alert = await post('/api/school/notices', school.teacher, { category: 'school_bus_delay', message: 'Bus 2 is running 30 minutes late.' });
    expect(alert.status).toBe(201);
    expect(alert.body.notice).toMatchObject({ category: 'school_bus_delay', title: 'School Bus Delay', message: 'Bus 2 is running 30 minutes late.' });
    const general = await post('/api/school/notices', school.admin, { title: 'PTA meeting', message: 'Friday at 4pm in the hall.' });
    expect(general.body.notice).toMatchObject({ category: 'general_info', title: 'PTA meeting' });

    for (const token of [school.admin, school.teacher, school.parent, school.security]) {
      const res = await get('/api/school/notices', token);
      expect(res.body.notices.map((n: { title: string; postedBy: string }) => [n.title, n.postedBy])).toEqual([
        ['PTA meeting', 'Admin apex'],
        ['School Bus Delay', 'Teacher apex'],
      ]);
    }
    expect((await get('/api/school/notices?category=school_bus_delay', school.parent)).body.total).toBe(1);
    expect((await get('/api/school/notices', other.parent)).body.notices).toEqual([]);

    // A teacher removes only their own; the admin any; another school none.
    const del = (id: number, token: string) => request(app).delete(`/api/school/notices/${id}`).set(bearer(token));
    expect((await del(general.body.notice.id, school.teacher)).status).toBe(403);
    expect((await del(alert.body.notice.id, other.admin)).status).toBe(404);
    expect((await del(alert.body.notice.id, school.parent)).status).toBe(403);
    expect((await del(alert.body.notice.id, school.teacher)).status).toBe(204);
    expect((await del(general.body.notice.id, school.admin)).status).toBe(204);
  });
});

describe('access rules', () => {
  it('keeps estate accounts and suspended members out of school routes', async () => {
    await prisma.membership.update({ where: { id: school.parentMembershipId }, data: { status: 'suspended' } });
    const suspended = await get('/api/school/students', school.parent);
    expect(suspended.status).toBe(403);
    expect(suspended.body.error.code).toBe('ACCOUNT_NOT_ACTIVE');

    const user = await prisma.user.create({ data: { fullName: 'Estate Admin', email: 'admin@estate.test', passwordHash } });
    const estate = await prisma.organization.create({
      data: { type: 'estate', name: 'Some Estate', address: 'x', city: 'y', totalHouses: 1, status: 'active', createdById: user.id },
    });
    await prisma.membership.create({ data: { userId: user.id, organizationId: estate.id, role: 'estate_admin', status: 'active' } });
    const estateAdmin = await signIn('admin@estate.test');

    for (const path of ['/api/school/students', '/api/school/logs', '/api/school/dashboard', '/api/school/notices', '/api/school/pickup-passes', '/api/school-admin/members', '/api/school-admin/classes']) {
      const res = await get(path, estateAdmin);
      expect(res.status, path).toBe(403);
      expect(res.body.error.code).toBe('INSUFFICIENT_ROLE');
    }
    // And a school account cannot use the estate side.
    expect((await get('/api/estate/passes', school.admin)).status).toBe(403);
  });
});
