import { existsSync } from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import sharp from 'sharp';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { features } from '../src/lib/features.js';
import { testOutbox } from '../src/lib/mailer.js';
import { prisma } from '../src/lib/prisma.js';
import { signQr } from '../src/lib/qr.js';
import { hashPassword } from '../src/modules/auth/password.js';
import { resetDatabase } from './helpers.js';

const app = createApp();
const PASSWORD = 'correct horse battery';
const HOUR = 60 * 60 * 1000;

let passwordHash: string;

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const get = (url: string, token: string) => request(app).get(url).set(bearer(token));
const post = (url: string, token: string, body: object = {}) => request(app).post(url).set(bearer(token)).send(body);
const patch = (url: string, token: string, body: object = {}) => request(app).patch(url).set(bearer(token)).send(body);
const login = (identifier: string, password = PASSWORD) => request(app).post('/api/auth/login').send({ identifier, password });
const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

async function signIn(email: string): Promise<string> {
  const res = await login(email);
  expect(res.status).toBe(200);
  return res.body.accessToken;
}

type RoleName =
  | 'estate_admin'
  | 'resident'
  | 'estate_security'
  | 'school_admin'
  | 'teacher'
  | 'parent'
  | 'school_security'
  | 'event_organizer'
  | 'event_security';

/** A verified user with one active membership, signed in. */
async function member(email: string, fullName: string, organizationId: number, role: RoleName, extra: object = {}) {
  const user = await prisma.user.create({ data: { fullName, email, passwordHash, emailVerifiedAt: new Date() } });
  const membership = await prisma.membership.create({ data: { userId: user.id, organizationId, role, status: 'active', ...extra } });
  return { userId: user.id, membershipId: membership.id, token: await signIn(email) };
}

async function organization(type: 'estate' | 'school' | 'event', name: string, adminEmail: string, adminRole: RoleName) {
  const owner = await prisma.user.create({ data: { fullName: `Admin of ${name}`, email: adminEmail, passwordHash, emailVerifiedAt: new Date() } });
  const created = await prisma.organization.create({ data: { type, name, status: 'active', createdById: owner.id } });
  await prisma.membership.create({ data: { userId: owner.id, organizationId: created.id, role: adminRole, status: 'active' } });
  return { organizationId: created.id, adminUserId: owner.id, admin: await signIn(adminEmail) };
}

/** The latest 6-digit code emailed to an address. */
function codeFor(email: string): string {
  const mail = [...testOutbox].reverse().find((item) => item.to === email && /\d{6}/.test(item.text));
  if (!mail) throw new Error(`No code was emailed to ${email}`);
  return /\b(\d{6})\b/.exec(mail.text)![1]!;
}

const mailsTo = (email: string) => testOutbox.filter((item) => item.to === email);

beforeEach(async () => {
  passwordHash ??= await hashPassword(PASSWORD);
  await resetDatabase();
  await prisma.emailCode.deleteMany();
  testOutbox.length = 0;
  features.requireEmailVerification = false;
});

afterEach(() => {
  features.requireEmailVerification = false;
});

afterAll(() => prisma.$disconnect());

// ===========================================================================
describe('signed QR codes', () => {
  const window = () => ({ validFrom: new Date(Date.now() - HOUR).toISOString(), validTo: new Date(Date.now() + HOUR).toISOString() });

  async function estate(tag: string) {
    const org = await organization('estate', `Estate ${tag}`, `admin@${tag}.test`, 'estate_admin');
    const street = await prisma.street.create({ data: { organizationId: org.organizationId, name: 'Block B' } });
    const house = await prisma.house.create({ data: { organizationId: org.organizationId, streetId: street.id, number: 'House 24' } });
    const resident = await member(`resident@${tag}.test`, 'Resident', org.organizationId, 'resident', { houseId: house.id });
    const security = await member(`security@${tag}.test`, 'Officer', org.organizationId, 'estate_security');
    return { ...org, resident: resident.token, security: security.token };
  }

  it('admits a genuine scanned QR, and still accepts the typed code', async () => {
    const e = await estate('emerald');
    const created = await post('/api/estate/passes', e.resident, { visitorName: 'Alice Smith', ...window() });
    const { id, code, qrData } = created.body.pass;

    expect(qrData).toBe(signQr('v', e.organizationId, code));
    expect(qrData).not.toBe(code);

    const scanned = await post('/api/estate/gate/lookup', e.security, { code: qrData });
    expect(scanned.body).toMatchObject({ verdict: 'valid', canAdmit: true, pass: { id } });
    // Scanners sometimes add spaces or a line break around the text.
    expect((await post('/api/estate/gate/lookup', e.security, { code: `  ${qrData}\n` })).body.verdict).toBe('valid');
    expect((await post('/api/estate/gate/lookup', e.security, { code: code.toLowerCase() })).body.verdict).toBe('valid');
  });

  it('rejects a QR that was made up, edited, or belongs to another estate', async () => {
    const e = await estate('emerald');
    const other = await estate('palm');
    const mine = (await post('/api/estate/passes', e.resident, { visitorName: 'Alice Smith', ...window() })).body.pass;
    const theirs = (await post('/api/estate/passes', other.resident, { visitorName: 'Other Guest', ...window() })).body.pass;

    const parts: string[] = mine.qrData.split('.');
    const swapLast = (text: string) => text.slice(0, -1) + (text.endsWith('A') ? 'B' : 'A');
    const forgeries = [
      // A different code under a real signature.
      [parts[0], parts[1], parts[2], 'ZZZZZZ', parts[4]].join('.'),
      // The right code with a damaged signature.
      [parts[0], parts[1], parts[2], parts[3], swapLast(parts[4]!)].join('.'),
      // Signature removed, or junk in its place.
      [parts[0], parts[1], parts[2], parts[3]].join('.'),
      [parts[0], parts[1], parts[2], parts[3], ''].join('.'),
      `PP1.v.${e.organizationId}.${mine.code}.AAAAAAAAAAAAAAAAAAAAAA`,
      // Re-labelled as belonging to this estate.
      theirs.qrData.replace(`.${other.organizationId}.`, `.${e.organizationId}.`),
    ];
    for (const forged of forgeries) {
      const res = await post('/api/estate/gate/lookup', e.security, { code: forged });
      expect(res.status).toBe(200);
      expect(res.body, forged).toMatchObject({
        verdict: 'invalid',
        canAdmit: false,
        pass: null,
        message: 'This QR code is not a genuine PassPoint code for this gate.',
      });
    }

    // A genuine QR, but issued by a different estate.
    const foreign = await post('/api/estate/gate/lookup', e.security, { code: theirs.qrData });
    expect(foreign.body).toMatchObject({ verdict: 'invalid', canAdmit: false, pass: null });

    const reasons = (await prisma.gateLog.findMany({ where: { organizationId: e.organizationId }, orderBy: { id: 'asc' } })).map((log) => log.reason);
    expect(reasons).toEqual([...forgeries.map(() => 'forged_qr'), 'wrong_organisation']);

    // None of that touched the real passes.
    expect((await get(`/api/estate/passes/${mine.id}`, e.resident)).body.pass.status).toBe('active');
    expect((await post('/api/estate/gate/lookup', e.security, { code: mine.qrData })).body.verdict).toBe('valid');
  });

  it('signs student cards, pickup passes and invitations, and keeps each kind to its own gate', async () => {
    // School
    const school = await organization('school', 'Apex Academy', 'admin@apex.test', 'school_admin');
    const schoolClass = await prisma.schoolClass.create({ data: { organizationId: school.organizationId, name: 'Primary 1' } });
    const parent = await member('parent@apex.test', 'Parent', school.organizationId, 'parent');
    const schoolSecurity = await member('security@apex.test', 'Officer', school.organizationId, 'school_security');
    const student = (await post('/api/school/students', school.admin, { fullName: 'David Oladimeji', classId: schoolClass.id, parentMembershipId: parent.membershipId })).body.student;
    const pickup = (
      await post('/api/school/pickup-passes', parent.token, {
        studentId: student.id,
        collectorName: 'Uncle John',
        collectorPhone: '+2348039991111',
        relationship: 'uncle',
        ...window(),
      })
    ).body.pickupPass;

    expect(student.qrData).toBe(signQr('s', school.organizationId, student.code));
    expect(pickup.qrData).toBe(signQr('p', school.organizationId, pickup.code));
    expect((await post('/api/school/gate/lookup', schoolSecurity.token, { code: student.qrData })).body).toMatchObject({ kind: 'student', verdict: 'valid', canCheckIn: true });
    expect((await post('/api/school/gate/lookup', schoolSecurity.token, { code: pickup.qrData })).body).toMatchObject({ kind: 'pickup_pass', verdict: 'valid', canRelease: true });
    const fakeCard = await post('/api/school/gate/lookup', schoolSecurity.token, { code: `PP1.s.${school.organizationId}.${student.code}.AAAAAAAAAAAAAAAAAAAAAA` });
    expect(fakeCard.body).toMatchObject({ kind: 'unknown', verdict: 'invalid', canCheckIn: false, canRelease: false });

    // Event
    const organizer = await organization('event', 'Royal Events', 'organizer@royal.test', 'event_organizer');
    const event = (await post('/api/event/events', organizer.admin, { title: 'Gala Night', startsAt: new Date(Date.now() + 48 * HOUR).toISOString(), venue: 'Eko Hotels', capacity: 50 })).body.event;
    const door = await member('door@royal.test', 'Door Officer', organizer.organizationId, 'event_security', { eventId: event.id });
    const invitation = (await post(`/api/event/events/${event.id}/invitations`, organizer.admin, { guestName: 'Dr. Adeleke' })).body.invitation;

    expect(invitation.qrData).toBe(signQr('i', organizer.organizationId, invitation.code));
    expect((await post('/api/event/gate/lookup', door.token, { code: invitation.qrData })).body).toMatchObject({ verdict: 'valid', canCheckIn: true });
    expect((await post('/api/event/gate/lookup', door.token, { code: invitation.qrData.slice(0, -2) + 'zz' })).body).toMatchObject({ verdict: 'invalid', canCheckIn: false });

    // A genuine code of the wrong kind or from elsewhere opens nothing.
    const wrongKind = signQr('s', organizer.organizationId, invitation.code);
    expect((await post('/api/event/gate/lookup', door.token, { code: wrongKind })).body.verdict).toBe('invalid');
    expect((await post('/api/event/gate/lookup', door.token, { code: student.qrData })).body.verdict).toBe('invalid');
    expect((await post('/api/school/gate/lookup', schoolSecurity.token, { code: invitation.qrData })).body.verdict).toBe('invalid');
    expect(await prisma.invitation.count({ where: { status: 'checked_in' } })).toBe(0);
  });
});

// ===========================================================================
describe('email verification', () => {
  const estateAdminBody = {
    fullName: 'Sarah Jenkins',
    email: 'sarah@estate.test',
    password: PASSWORD,
    organizationType: 'estate',
    role: 'estate_admin',
    estateName: 'Emerald Court Estate',
    address: '1 Admiralty Way',
    city: 'Lagos',
    totalHouses: 120,
  };

  async function superAdmin(): Promise<string> {
    await prisma.user.create({ data: { fullName: 'Root', email: 'root@passpoint.test', passwordHash, isSuperAdmin: true, emailVerifiedAt: new Date() } });
    return signIn('root@passpoint.test');
  }

  beforeEach(() => {
    features.requireEmailVerification = true;
  });

  it('emails a code at sign-up and holds the organisation back until it is entered', async () => {
    const root = await superAdmin();
    const registered = await request(app).post('/api/auth/register').send(estateAdminBody);
    expect(registered.status).toBe(201);
    expect(registered.body.emailVerificationRequired).toBe(true);
    expect(registered.body.user.emailVerified).toBe(false);
    const token: string = registered.body.accessToken;
    const organizationId: number = registered.body.registration.organization.id;

    const mail = mailsTo('sarah@estate.test');
    expect(mail).toHaveLength(1);
    expect(mail[0]!.subject).toMatch(/^\d{6} is your PassPoint verification code$/);
    expect(mail[0]!.text).toContain('Hello Sarah,');
    const code = codeFor('sarah@estate.test');
    // Only a keyed hash of the code is stored.
    const stored = await prisma.emailCode.findFirstOrThrow();
    expect(stored.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored.codeHash).not.toContain(code);
    expect(JSON.stringify(registered.body)).not.toContain(code);

    // The super admin cannot activate an organisation whose admin is unconfirmed.
    const early = await patch(`/api/admin/organizations/${organizationId}/status`, root, { status: 'active' });
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe('EMAIL_NOT_VERIFIED');

    const wrong = await post('/api/auth/verify-email', token, { code: code === '000000' ? '111111' : '000000' });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.code).toBe('INVALID_OR_EXPIRED_CODE');
    expect((await post('/api/auth/verify-email', token, { code: '12345' })).body.error.details.fields.code).toBe('Enter the 6-digit code.');
    expect((await request(app).post('/api/auth/verify-email').send({ code })).status).toBe(401);

    const verified = await post('/api/auth/verify-email', token, { code });
    expect(verified.status).toBe(200);
    expect(verified.body.user.emailVerified).toBe(true);
    // A code works once.
    expect((await post('/api/auth/verify-email', token, { code })).status).toBe(409);

    expect((await patch(`/api/admin/organizations/${organizationId}/status`, root, { status: 'active' })).status).toBe(200);
    const session = await login('sarah@estate.test');
    expect(session.body.activeMembership).toMatchObject({ role: 'estate_admin', canEnter: true });
  });

  it('keeps unconfirmed sign-ups out of the admin\'s approval queue', async () => {
    const estate = await organization('estate', 'Emerald Court Estate', 'admin@emerald.test', 'estate_admin');
    const joined = await request(app).post('/api/auth/register').send({
      fullName: 'Officer Mike',
      email: 'mike@security.test',
      password: PASSWORD,
      organizationType: 'estate',
      role: 'estate_security',
      estateId: estate.organizationId,
    });
    expect(joined.body.emailVerificationRequired).toBe(true);
    const token: string = joined.body.accessToken;
    const membershipId: number = joined.body.registration.id;

    expect((await get('/api/memberships/organization', estate.admin)).body.memberships).toEqual([]);
    const forced = await patch(`/api/memberships/organization/${membershipId}`, estate.admin, { status: 'active' });
    expect(forced.status).toBe(409);
    expect(forced.body.error.code).toBe('EMAIL_NOT_VERIFIED');

    // Even if the membership were active, an unconfirmed user cannot enter it.
    await prisma.membership.update({ where: { id: membershipId }, data: { status: 'active' } });
    const blocked = await post('/api/auth/select-membership', token, { membershipId });
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('EMAIL_NOT_VERIFIED');
    expect((await login('mike@security.test')).body.activeMembership).toBeNull();
    await prisma.membership.update({ where: { id: membershipId }, data: { status: 'pending' } });

    await post('/api/auth/verify-email', token, { code: codeFor('mike@security.test') });
    expect((await get('/api/memberships/organization', estate.admin)).body.memberships).toHaveLength(1);
    expect((await patch(`/api/memberships/organization/${membershipId}`, estate.admin, { status: 'active' })).status).toBe(200);
    expect((await login('mike@security.test')).body.activeMembership).toMatchObject({ role: 'estate_security' });
  });

  it('kills a code after five wrong guesses and limits how often a new one is sent', async () => {
    const registered = await request(app).post('/api/auth/register').send(estateAdminBody);
    const token: string = registered.body.accessToken;
    const code = codeFor('sarah@estate.test');
    const wrongCode = code === '999999' ? '888888' : '999999';

    for (let attempt = 0; attempt < 5; attempt++) {
      expect((await post('/api/auth/verify-email', token, { code: wrongCode })).status).toBe(400);
    }
    // The right code no longer works: it was used up by the guessing.
    expect((await post('/api/auth/verify-email', token, { code })).status).toBe(400);

    // Asking again straight away is refused.
    const soon = await post('/api/auth/verify-email/resend', token);
    expect(soon.status).toBe(429);
    expect(soon.body.error.code).toBe('CODE_RECENTLY_SENT');
    expect(Number(soon.headers['retry-after'])).toBeGreaterThan(0);

    // A minute later a fresh code is sent, and it works.
    await prisma.emailCode.updateMany({ data: { createdAt: new Date(Date.now() - 2 * 60 * 1000) } });
    expect((await post('/api/auth/verify-email/resend', token)).status).toBe(200);
    const fresh = codeFor('sarah@estate.test');
    expect(mailsTo('sarah@estate.test')).toHaveLength(2);
    expect((await post('/api/auth/verify-email', token, { code: fresh })).status).toBe(200);

    // No more than five codes in an hour.
    const other = await request(app).post('/api/auth/register').send({ ...estateAdminBody, email: 'second@estate.test', estateName: 'Second Estate' });
    for (let sent = 1; sent < 5; sent++) {
      await prisma.emailCode.updateMany({ where: { user: { email: 'second@estate.test' } }, data: { createdAt: new Date(Date.now() - 2 * 60 * 1000) } });
      expect((await post('/api/auth/verify-email/resend', other.body.accessToken)).status).toBe(200);
    }
    await prisma.emailCode.updateMany({ where: { user: { email: 'second@estate.test' } }, data: { createdAt: new Date(Date.now() - 2 * 60 * 1000) } });
    const tooMany = await post('/api/auth/verify-email/resend', other.body.accessToken);
    expect(tooMany.status).toBe(429);
    expect(tooMany.body.error.code).toBe('TOO_MANY_CODES');
  });

  it('treats users an admin created as already confirmed', async () => {
    const estate = await organization('estate', 'Emerald Court Estate', 'admin@emerald.test', 'estate_admin');
    const created = await post('/api/estate-admin/users', estate.admin, {
      role: 'estate_security',
      fullName: 'Officer Tunde',
      email: 'tunde@example.test',
      password: 'starter passphrase 1',
    });
    expect(created.status).toBe(201);
    const session = await request(app).post('/api/auth/login').send({ identifier: 'tunde@example.test', password: 'starter passphrase 1' });
    expect(session.body.user).toMatchObject({ emailVerified: true, mustChangePassword: true });
    expect(session.body.activeMembership).toMatchObject({ role: 'estate_security', canEnter: true });
    expect(mailsTo('tunde@example.test')).toEqual([]);
  });
});

// ===========================================================================
describe('forgot password', () => {
  const forgot = (email: string) => request(app).post('/api/auth/forgot-password').send({ email });
  const reset = (body: object) => request(app).post('/api/auth/reset-password').send(body);

  it('answers the same for any email, and only mails real accounts', async () => {
    await organization('estate', 'Emerald Court Estate', 'sarah@estate.test', 'estate_admin');

    const known = await forgot('SARAH@estate.test');
    const unknown = await forgot('nobody@estate.test');
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(known.body).toEqual(unknown.body);
    expect(known.body.message).toBe('If that email has a PassPoint account, we have sent it a code to reset the password.');

    expect(mailsTo('sarah@estate.test')).toHaveLength(1);
    expect(mailsTo('sarah@estate.test')[0]!.subject).toMatch(/password reset code$/);
    expect(mailsTo('nobody@estate.test')).toEqual([]);

    // Asking again at once sends nothing more, and still says the same thing.
    expect((await forgot('sarah@estate.test')).body).toEqual(known.body);
    expect(mailsTo('sarah@estate.test')).toHaveLength(1);

    // A suspended account gets no code.
    await prisma.user.update({ where: { email: 'sarah@estate.test' }, data: { status: 'suspended' } });
    await prisma.emailCode.deleteMany();
    await forgot('sarah@estate.test');
    expect(mailsTo('sarah@estate.test')).toHaveLength(1);
    expect((await forgot('not-an-email')).status).toBe(400);
  });

  it('sets a new password with the code, signs everyone out and tells the owner', async () => {
    await organization('estate', 'Emerald Court Estate', 'sarah@estate.test', 'estate_admin');
    const before = await login('sarah@estate.test');

    // Locked out by wrong guesses: a reset must still get them back in.
    for (let attempt = 0; attempt < 3; attempt++) await login('sarah@estate.test', 'wrong guess ' + attempt);
    expect((await login('sarah@estate.test')).status).toBe(429);

    await forgot('sarah@estate.test');
    const code = codeFor('sarah@estate.test');
    const NEW_PASSWORD = 'a brand new passphrase';
    const wrongCode = code === '000000' ? '111111' : '000000';

    const bad = await reset({ email: 'sarah@estate.test', code: wrongCode, newPassword: NEW_PASSWORD });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_OR_EXPIRED_CODE');
    // An unknown email fails exactly like a wrong code.
    const ghost = await reset({ email: 'nobody@estate.test', code, newPassword: NEW_PASSWORD });
    expect(ghost.body).toEqual(bad.body);
    expect((await reset({ email: 'sarah@estate.test', code, newPassword: 'password123' })).body.error.code).toBe('WEAK_PASSWORD');

    const done = await reset({ email: 'sarah@estate.test', code, newPassword: NEW_PASSWORD });
    expect(done.status).toBe(200);
    expect(done.body).toEqual({ message: 'Your password has been reset. Sign in with the new one.' });

    expect((await login('sarah@estate.test', PASSWORD)).status).toBe(401);
    expect((await login('sarah@estate.test', NEW_PASSWORD)).status).toBe(200);
    expect((await request(app).post('/api/auth/refresh').send({ refreshToken: before.body.refreshToken })).status).toBe(401);
    // The code cannot be used a second time.
    expect((await reset({ email: 'sarah@estate.test', code, newPassword: 'yet another passphrase' })).status).toBe(400);

    await settle();
    expect(mailsTo('sarah@estate.test').map((mail) => mail.subject).at(-1)).toBe('Your PassPoint password was changed');
  });

  it('refuses a code that has expired', async () => {
    await organization('estate', 'Emerald Court Estate', 'sarah@estate.test', 'estate_admin');
    await forgot('sarah@estate.test');
    const code = codeFor('sarah@estate.test');
    await prisma.emailCode.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });

    const late = await reset({ email: 'sarah@estate.test', code, newPassword: 'a brand new passphrase' });
    expect(late.status).toBe(400);
    expect(late.body.error.code).toBe('INVALID_OR_EXPIRED_CODE');
    expect((await login('sarah@estate.test')).status).toBe(200);
  });
});

// ===========================================================================
describe('changing the sign-in email with confirmation', () => {
  it('changes nothing until the code sent to the new address is entered', async () => {
    features.requireEmailVerification = true;
    const estate = await organization('estate', 'Emerald Court Estate', 'sarah@estate.test', 'estate_admin');
    await organization('estate', 'Palm Grove', 'taken@estate.test', 'estate_admin');

    expect((await post('/api/profile/change-email', estate.admin, { newEmail: 'taken@estate.test', currentPassword: PASSWORD })).body.error.code).toBe('EMAIL_IN_USE');
    expect((await post('/api/profile/change-email', estate.admin, { newEmail: 'new@estate.test', currentPassword: 'not my password' })).body.error.code).toBe('INCORRECT_PASSWORD');

    const asked = await post('/api/profile/change-email', estate.admin, { newEmail: 'New@Estate.test', currentPassword: PASSWORD });
    expect(asked.status).toBe(200);
    expect(asked.body).toEqual({
      message: 'We sent a code to new@estate.test. Enter it to finish changing your email.',
      pendingEmail: 'new@estate.test',
      confirmationRequired: true,
    });
    // The code went to the new address, not the old one.
    expect(mailsTo('new@estate.test')).toHaveLength(1);
    expect(mailsTo('sarah@estate.test')).toEqual([]);
    // Still the old email for now.
    expect((await get('/api/profile', estate.admin)).body.user.email).toBe('sarah@estate.test');
    expect((await login('new@estate.test')).status).toBe(401);

    const code = codeFor('new@estate.test');
    expect((await post('/api/profile/change-email/confirm', estate.admin, { code: code === '000000' ? '111111' : '000000' })).status).toBe(400);
    const confirmed = await post('/api/profile/change-email/confirm', estate.admin, { code });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.user).toMatchObject({ email: 'new@estate.test', emailVerified: true });

    expect((await login('sarah@estate.test')).status).toBe(401);
    expect((await login('new@estate.test')).body.activeMembership).toMatchObject({ role: 'estate_admin' });
    await settle();
    // The old address is told, in case it was not the owner.
    const notice = mailsTo('sarah@estate.test');
    expect(notice).toHaveLength(1);
    expect(notice[0]!.subject).toBe('Your PassPoint sign-in email was changed');
    expect(notice[0]!.text).toContain('new@estate.test');
  });
});

// ===========================================================================
describe('photo uploads', () => {
  const uploadDir = path.resolve(env.UPLOAD_DIR);
  const picture = (format: 'png' | 'jpeg' = 'png', size = 1200) =>
    sharp({ create: { width: size, height: Math.round(size / 2), channels: 3, background: { r: 200, g: 30, b: 40 } } })
      [format]()
      .toBuffer();
  const upload = (url: string, token: string, file: Buffer, contentType = 'image/png', filename = 'photo.png') =>
    request(app).post(url).set(bearer(token)).attach('photo', file, { filename, contentType });
  const storedFile = async (email: string) => (await prisma.user.findUniqueOrThrow({ where: { email } })).photoFile;

  it('stores a profile picture as a small clean image and serves it only to the right people', async () => {
    const estate = await organization('estate', 'Emerald Court Estate', 'sarah@estate.test', 'estate_admin');
    const neighbour = await member('ola@estate.test', 'Ola', estate.organizationId, 'resident');
    const stranger = await organization('estate', 'Palm Grove', 'stranger@palm.test', 'estate_admin');
    await prisma.user.create({ data: { fullName: 'Root', email: 'root@passpoint.test', passwordHash, isSuperAdmin: true, emailVerifiedAt: new Date() } });
    const root = await signIn('root@passpoint.test');

    // A photo straight from a camera carries hidden details; they must not be kept.
    const withHiddenData = await sharp(await picture('jpeg'))
      .withMetadata({ exif: { IFD0: { Copyright: 'secret-location-data' } } })
      .jpeg()
      .toBuffer();
    expect((await sharp(withHiddenData).metadata()).exif).toBeDefined();

    const res = await upload('/api/profile/photo', estate.admin, withHiddenData, 'image/jpeg', 'me.jpg');
    expect(res.status).toBe(201);
    expect(res.body.user.photoUrl).toMatch(new RegExp(`^/api/users/${estate.adminUserId}/photo\\?v=[0-9a-f]{8}$`));
    const first = (await storedFile('sarah@estate.test'))!;
    expect(first).toMatch(/^[0-9a-f-]{36}\.webp$/);
    expect(existsSync(path.join(uploadDir, first))).toBe(true);

    const fetched = await get(res.body.user.photoUrl, estate.admin).buffer(true).parse((response, done) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => done(null, Buffer.concat(chunks)));
    });
    expect(fetched.status).toBe(200);
    expect(fetched.headers['content-type']).toBe('image/webp');
    expect(fetched.headers['cache-control']).toBe('private, max-age=300');
    const meta = await sharp(fetched.body as Buffer).metadata();
    expect(meta.format).toBe('webp');
    expect(Math.max(meta.width!, meta.height!)).toBe(800);
    expect(meta.exif).toBeUndefined();
    expect((fetched.body as Buffer).includes('secret-location-data')).toBe(false);

    // Someone in the same estate and the super admin may see it; a stranger and the public may not.
    const url = `/api/users/${estate.adminUserId}/photo`;
    expect((await get(url, neighbour.token)).status).toBe(200);
    expect((await get(url, root)).status).toBe(200);
    expect((await get(url, stranger.admin)).status).toBe(404);
    expect((await request(app).get(url)).status).toBe(401);
    expect((await get('/api/users/999999/photo', estate.admin)).status).toBe(404);

    // A new picture replaces the old file; removing it deletes the file.
    await upload('/api/profile/photo', estate.admin, await picture());
    const second = (await storedFile('sarah@estate.test'))!;
    expect(second).not.toBe(first);
    expect(existsSync(path.join(uploadDir, first))).toBe(false);
    expect(existsSync(path.join(uploadDir, second))).toBe(true);

    const removed = await request(app).delete('/api/profile/photo').set(bearer(estate.admin));
    expect(removed.body.user.photoUrl).toBeNull();
    expect(existsSync(path.join(uploadDir, second))).toBe(false);
    expect((await get(url, estate.admin)).status).toBe(404);
  });

  it('refuses files that are not safe pictures', async () => {
    const estate = await organization('estate', 'Emerald Court Estate', 'sarah@estate.test', 'estate_admin');
    const png = await picture();

    // Not a picture type at all.
    const pdf = await upload('/api/profile/photo', estate.admin, Buffer.from('%PDF-1.4 fake'), 'application/pdf', 'doc.pdf');
    expect(pdf.status).toBe(400);
    expect(pdf.body.error.code).toBe('UNSUPPORTED_IMAGE_TYPE');

    // A script or web page pretending to be a picture.
    for (const fake of ['<script>alert(1)</script>', '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>', 'MZ fake program']) {
      const res = await upload('/api/profile/photo', estate.admin, Buffer.from(fake), 'image/png', 'photo.png');
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_IMAGE');
    }
    // A real picture cut off half way.
    expect((await upload('/api/profile/photo', estate.admin, png.subarray(0, 40), 'image/png')).body.error.code).toBe('INVALID_IMAGE');

    // Too big.
    const huge = await upload('/api/profile/photo', estate.admin, Buffer.alloc(5 * 1024 * 1024 + 10, 1), 'image/png');
    expect(huge.status).toBe(413);
    expect(huge.body.error.code).toBe('IMAGE_TOO_LARGE');

    // Wrong field name, or nothing sent.
    const wrongField = await request(app).post('/api/profile/photo').set(bearer(estate.admin)).attach('avatar', png, { filename: 'a.png', contentType: 'image/png' });
    expect(wrongField.status).toBe(400);
    expect((await post('/api/profile/photo', estate.admin)).body.error.code).toBe('PHOTO_REQUIRED');
    expect((await request(app).post('/api/profile/photo').attach('photo', png, { filename: 'a.png', contentType: 'image/png' })).status).toBe(401);

    expect(await storedFile('sarah@estate.test')).toBeNull();
  });

  it('lets a parent or the admin set a child\'s photo, visible only inside the school', async () => {
    const school = await organization('school', 'Apex Academy', 'admin@apex.test', 'school_admin');
    const schoolClass = await prisma.schoolClass.create({ data: { organizationId: school.organizationId, name: 'Primary 1' } });
    const parent = await member('parent@apex.test', 'Parent', school.organizationId, 'parent');
    const otherParent = await member('other@apex.test', 'Other Parent', school.organizationId, 'parent');
    const teacher = await member('teacher@apex.test', 'Teacher', school.organizationId, 'teacher', { classId: schoolClass.id });
    const security = await member('security@apex.test', 'Officer', school.organizationId, 'school_security');
    const outsider = await organization('school', 'Brookside', 'admin@brook.test', 'school_admin');
    const child = (await post('/api/school/students', school.admin, { fullName: 'David Oladimeji', classId: schoolClass.id, parentMembershipId: parent.membershipId })).body.student;
    expect(child.photoUrl).toBeNull();
    const url = `/api/school/students/${child.id}/photo`;
    const png = await picture();

    // Only the child's parent or the admin may upload.
    for (const token of [otherParent.token, outsider.admin]) expect((await upload(url, token, png)).status).toBe(404);
    for (const token of [teacher.token, security.token]) expect((await upload(url, token, png)).status).toBe(403);
    expect(await prisma.student.count({ where: { photoFile: { not: null } } })).toBe(0);

    const res = await upload(url, parent.token, png);
    expect(res.status).toBe(201);
    expect(res.body.student.photoUrl).toMatch(new RegExp(`^/api/school/students/${child.id}/photo\\?v=[0-9a-f]{8}$`));
    const stored = (await prisma.student.findUniqueOrThrow({ where: { id: child.id } })).photoFile!;

    // Parent, teacher of the class, security and admin see it; everyone else does not.
    for (const token of [parent.token, teacher.token, security.token, school.admin]) {
      const seen = await get(url, token);
      expect(seen.status).toBe(200);
      expect(seen.headers['content-type']).toBe('image/webp');
    }
    for (const token of [otherParent.token, outsider.admin]) expect((await get(url, token)).status).toBe(404);
    expect((await request(app).get(url)).status).toBe(401);
    // The gate shows the photo with the student.
    expect((await post('/api/school/gate/lookup', security.token, { code: child.code })).body.student.photoUrl).toBe(res.body.student.photoUrl);

    expect((await request(app).delete(url).set(bearer(teacher.token))).status).toBe(403);
    const removed = await request(app).delete(url).set(bearer(school.admin));
    expect(removed.body.student.photoUrl).toBeNull();
    expect(existsSync(path.join(uploadDir, stored))).toBe(false);
  });
});
