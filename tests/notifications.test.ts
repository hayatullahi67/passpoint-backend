import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { features } from '../src/lib/features.js';
import { testOutbox } from '../src/lib/mailer.js';
import { prisma } from '../src/lib/prisma.js';
import { testPushes } from '../src/lib/push.js';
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
/** Pushes leave in the background just after the response. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 250));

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

interface Person {
  userId: number;
  membershipId: number;
  token: string;
  /** This person's phone, already registered for pushes. */
  device: string;
}

async function signIn(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ identifier: email, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.accessToken;
}

const deviceOf = (email: string) => `fcm-device-token-of-${email}`;

/** A verified user with one active membership, signed in, with a phone registered. */
async function member(email: string, fullName: string, organizationId: number, role: RoleName, extra: object = {}): Promise<Person> {
  const user = await prisma.user.create({ data: { fullName, email, passwordHash, emailVerifiedAt: new Date() } });
  const membership = await prisma.membership.create({ data: { userId: user.id, organizationId, role, status: 'active', ...extra } });
  const token = await signIn(email);
  const registered = await post('/api/notifications/devices', token, { token: deviceOf(email), platform: 'android' });
  expect(registered.status).toBe(204);
  return { userId: user.id, membershipId: membership.id, token, device: deviceOf(email) };
}

async function organization(type: 'estate' | 'school' | 'event', name: string, adminEmail: string, adminRole: RoleName) {
  const owner = await prisma.user.create({ data: { fullName: `Admin of ${name}`, email: adminEmail, passwordHash, emailVerifiedAt: new Date() } });
  const created = await prisma.organization.create({ data: { type, name, status: 'active', createdById: owner.id } });
  await prisma.membership.create({ data: { userId: owner.id, organizationId: created.id, role: adminRole, status: 'active' } });
  const token = await signIn(adminEmail);
  await post('/api/notifications/devices', token, { token: deviceOf(adminEmail), platform: 'android' });
  return { organizationId: created.id, userId: owner.id, token, device: deviceOf(adminEmail) };
}

interface Listed {
  id: number;
  type: string;
  title: string;
  body: string;
  data: Record<string, string | number>;
  read: boolean;
  organization: { id: number; name: string } | null;
}

const inbox = async (token: string): Promise<Listed[]> => (await get('/api/notifications', token)).body.notifications;
const types = async (token: string) => (await inbox(token)).map((item) => item.type);
/** The phones the newest push of a type went to. */
const pushedTo = (type: string) => [...testPushes].reverse().find((push) => push.data['type'] === type)?.tokens.sort() ?? null;

const window = () => ({ validFrom: new Date(Date.now() - HOUR).toISOString(), validTo: new Date(Date.now() + HOUR).toISOString() });

beforeEach(async () => {
  passwordHash ??= await hashPassword(PASSWORD);
  await resetDatabase();
  testPushes.length = 0;
  testOutbox.length = 0;
  features.requireEmailVerification = false;
});

afterEach(() => {
  features.requireEmailVerification = false;
});

afterAll(() => prisma.$disconnect());

// ===========================================================================
describe('phones', () => {
  it('registers a phone for the signed-in user and moves it when someone else signs in on it', async () => {
    const estate = await organization('estate', 'Emerald Court', 'admin@emerald.test', 'estate_admin');
    const ola = await member('ola@emerald.test', 'Ola', estate.organizationId, 'resident');
    const sharedPhone = 'fcm-token-of-the-shared-family-phone';

    expect((await post('/api/notifications/devices', ola.token, { token: sharedPhone, platform: 'ios' })).status).toBe(204);
    // Registering the same phone again changes nothing.
    await post('/api/notifications/devices', ola.token, { token: sharedPhone, platform: 'ios' });
    expect(await prisma.deviceToken.count({ where: { userId: ola.userId } })).toBe(2);

    // The admin signs in on that phone: it is theirs now, not Ola's.
    await post('/api/notifications/devices', estate.token, { token: sharedPhone, platform: 'ios' });
    const owner = await prisma.deviceToken.findUniqueOrThrow({ where: { token: sharedPhone } });
    expect(owner.userId).toBe(estate.userId);
    expect(await prisma.deviceToken.count({ where: { userId: ola.userId } })).toBe(1);

    // Signing out removes only your own phone.
    const notMine = await request(app).delete('/api/notifications/devices').set(bearer(ola.token)).send({ token: sharedPhone });
    expect(notMine.status).toBe(204);
    expect(await prisma.deviceToken.count({ where: { token: sharedPhone } })).toBe(1);
    await request(app).delete('/api/notifications/devices').set(bearer(estate.token)).send({ token: sharedPhone });
    expect(await prisma.deviceToken.count({ where: { token: sharedPhone } })).toBe(0);

    expect((await post('/api/notifications/devices', ola.token, { token: 'short', platform: 'android' })).status).toBe(400);
    expect((await post('/api/notifications/devices', ola.token, { token: sharedPhone, platform: 'windows' })).status).toBe(400);
    expect((await post('/api/notifications/devices', ola.token, { token: sharedPhone, platform: 'ios', userId: 1 })).status).toBe(400);
    expect((await request(app).post('/api/notifications/devices').send({ token: sharedPhone, platform: 'ios' })).status).toBe(401);
  });

  it('keeps at most ten phones per person', async () => {
    const estate = await organization('estate', 'Emerald Court', 'admin@emerald.test', 'estate_admin');
    for (let n = 0; n < 12; n++) {
      await post('/api/notifications/devices', estate.token, { token: `fcm-token-number-${String(n).padStart(3, '0')}-padding`, platform: 'android' });
    }
    expect(await prisma.deviceToken.count({ where: { userId: estate.userId } })).toBe(10);
  });
});

// ===========================================================================
describe('estate notifications', () => {
  async function estate(tag: string) {
    const org = await organization('estate', `Estate ${tag}`, `admin@${tag}.test`, 'estate_admin');
    const street = await prisma.street.create({ data: { organizationId: org.organizationId, name: 'Block B' } });
    const house = await prisma.house.create({ data: { organizationId: org.organizationId, streetId: street.id, number: 'House 24' } });
    const other = await prisma.house.create({ data: { organizationId: org.organizationId, streetId: street.id, number: 'House 25' } });
    const ola = await member(`ola@${tag}.test`, 'Ola', org.organizationId, 'resident', { houseId: house.id });
    const spouse = await member(`spouse@${tag}.test`, 'Spouse', org.organizationId, 'resident', { houseId: house.id });
    const neighbour = await member(`neighbour@${tag}.test`, 'Neighbour', org.organizationId, 'resident', { houseId: other.id });
    const security = await member(`security@${tag}.test`, 'Officer', org.organizationId, 'estate_security');
    return { ...org, houseId: house.id, ola, spouse, neighbour, security };
  }

  it('tells the resident when their visitor arrives, is refused, and leaves', async () => {
    const e = await estate('emerald');
    const elsewhere = await estate('palm');
    const pass = (await post('/api/estate/passes', e.ola.token, { visitorName: 'Alice Smith', ...window() })).body.pass;

    await post(`/api/estate/gate/passes/${pass.id}/deny`, e.security.token, { reason: 'No ID card' });
    await post(`/api/estate/gate/passes/${pass.id}/admit`, e.security.token);
    await post(`/api/estate/gate/passes/${pass.id}/checkout`, e.security.token, { reason: 'Resident not answering' });
    await settle();

    const list = await inbox(e.ola.token);
    expect(list.map((item) => item.type)).toEqual(['visitor.left', 'visitor.arrived', 'visitor.refused']);
    expect(list[1]).toMatchObject({
      title: 'Your visitor has arrived',
      body: 'Alice Smith was let in at the gate for Block B, House 24.',
      read: false,
      organization: { id: e.organizationId, name: 'Estate emerald' },
      data: { passId: pass.id, organizationId: e.organizationId },
    });
    expect(list[2]!.body).toBe('Alice Smith was turned away at the gate: No ID card');

    // Pushed to Ola's phone, and to nobody else's.
    expect(pushedTo('visitor.arrived')).toEqual([e.ola.device]);
    const push = testPushes.find((item) => item.data['type'] === 'visitor.arrived')!;
    expect(push).toMatchObject({ title: 'Your visitor has arrived', data: { type: 'visitor.arrived', passId: String(pass.id), organizationId: String(e.organizationId) } });

    // The housemate, the neighbour, the officer, the admin and another estate hear nothing.
    for (const token of [e.spouse.token, e.neighbour.token, e.security.token, e.token, elsewhere.ola.token, elsewhere.token]) {
      expect(await types(token)).toEqual([]);
    }
  });

  it('tells everyone living in the house when the admin issued the code', async () => {
    const e = await estate('emerald');
    const pass = (await post('/api/estate/passes', e.token, { visitorName: 'Plumber Pete', houseId: e.houseId, ...window() })).body.pass;
    await post(`/api/estate/gate/passes/${pass.id}/admit`, e.security.token);
    await settle();

    expect(await types(e.ola.token)).toEqual(['visitor.arrived']);
    expect(await types(e.spouse.token)).toEqual(['visitor.arrived']);
    expect(await types(e.neighbour.token)).toEqual([]);
    expect(pushedTo('visitor.arrived')).toEqual([e.ola.device, e.spouse.device].sort());
  });

  it('sends an estate notice to every member except the admin who posted it', async () => {
    const e = await estate('emerald');
    const elsewhere = await estate('palm');
    // A suspended resident is not told.
    await prisma.membership.update({ where: { id: e.neighbour.membershipId }, data: { status: 'suspended' } });

    await post('/api/estate-admin/notices', e.token, { title: 'Water shutdown', message: 'Water will be off on Saturday.' });
    await settle();

    for (const person of [e.ola, e.spouse, e.security]) {
      expect((await inbox(person.token))[0]).toMatchObject({ type: 'notice.posted', title: 'Water shutdown', body: 'Water will be off on Saturday.' });
    }
    expect(await prisma.notification.count({ where: { userId: { in: [e.userId, e.neighbour.userId, elsewhere.ola.userId] } } })).toBe(0);
    expect(pushedTo('notice.posted')).toEqual([e.ola.device, e.spouse.device, e.security.device].sort());
  });
});

// ===========================================================================
describe('registration and approval notifications', () => {
  const register = (body: object) => request(app).post('/api/auth/register').send(body);
  const securityBody = (estateId: number, email = 'mike@security.test') => ({
    fullName: 'Officer Mike',
    email,
    password: PASSWORD,
    organizationType: 'estate',
    role: 'estate_security',
    estateId,
  });

  it('tells the admin about a new registration and the member about the decision', async () => {
    const estate = await organization('estate', 'Emerald Court', 'admin@emerald.test', 'estate_admin');
    const other = await organization('estate', 'Palm Grove', 'admin@palm.test', 'estate_admin');

    const joined = await register(securityBody(estate.organizationId));
    const membershipId: number = joined.body.registration.id;
    await post('/api/notifications/devices', joined.body.accessToken, { token: 'fcm-device-token-of-officer-mike', platform: 'android' });

    const admin = await inbox(estate.token);
    expect(admin).toHaveLength(1);
    expect(admin[0]).toMatchObject({
      type: 'membership.pending',
      title: 'New registration awaiting approval',
      body: 'Officer Mike registered as Estate Security at Emerald Court.',
      data: { membershipId },
    });
    expect(await types(other.token)).toEqual([]);

    await patch(`/api/memberships/organization/${membershipId}`, estate.token, { status: 'active' });
    await settle();
    const mine = await inbox(joined.body.accessToken);
    expect(mine[0]).toMatchObject({
      type: 'membership.approved',
      title: 'Your registration was approved',
      body: 'You can now use Hentory as Estate Security at Emerald Court.',
    });
    expect(pushedTo('membership.approved')).toEqual(['fcm-device-token-of-officer-mike']);

    await patch(`/api/memberships/organization/${membershipId}`, estate.token, { status: 'suspended' });
    expect((await inbox(joined.body.accessToken))[0]).toMatchObject({ type: 'membership.suspended', title: 'Your registration was suspended' });
  });

  it('waits for the email to be confirmed before telling the admin', async () => {
    features.requireEmailVerification = true;
    const estate = await organization('estate', 'Emerald Court', 'admin@emerald.test', 'estate_admin');

    const joined = await register(securityBody(estate.organizationId));
    expect(await types(estate.token)).toEqual([]);

    const code = /\b(\d{6})\b/.exec(testOutbox.find((mail) => mail.to === 'mike@security.test')!.text)![1]!;
    await post('/api/auth/verify-email', joined.body.accessToken, { code });
    expect(await types(estate.token)).toEqual(['membership.pending']);
  });

  it('tells the super admins about a new organisation, and its admin when it is activated', async () => {
    const rootUser = await prisma.user.create({ data: { fullName: 'Root', email: 'root@passpoint.test', passwordHash, isSuperAdmin: true, emailVerifiedAt: new Date() } });
    const root = await signIn('root@passpoint.test');
    await post('/api/notifications/devices', root, { token: 'fcm-device-token-of-the-super-admin', platform: 'android' });

    const registered = await register({
      fullName: 'Sarah Jenkins',
      email: 'sarah@estate.test',
      password: PASSWORD,
      organizationType: 'estate',
      role: 'estate_admin',
      estateName: 'Emerald Court Estate',
      address: '1 Admiralty Way',
      city: 'Lagos',
      totalHouses: 120,
    });
    const organizationId: number = registered.body.registration.organization.id;
    await settle();

    expect((await inbox(root))[0]).toMatchObject({
      type: 'organization.pending',
      title: 'New organisation awaiting activation',
      body: 'Sarah Jenkins registered Emerald Court Estate (Estate).',
    });
    expect(pushedTo('organization.pending')).toEqual(['fcm-device-token-of-the-super-admin']);
    expect(rootUser.id).toBeGreaterThan(0);

    await patch(`/api/admin/organizations/${organizationId}/status`, root, { status: 'active' });
    expect((await inbox(registered.body.accessToken))[0]).toMatchObject({
      type: 'organization.activated',
      title: 'Emerald Court Estate is now active',
    });
  });

  it('tells the admin about a house change request and the resident about the decision', async () => {
    const estate = await organization('estate', 'Emerald Court', 'admin@emerald.test', 'estate_admin');
    const street = await prisma.street.create({ data: { organizationId: estate.organizationId, name: 'Block B' } });
    const house24 = await prisma.house.create({ data: { organizationId: estate.organizationId, streetId: street.id, number: 'House 24' } });
    const house25 = await prisma.house.create({ data: { organizationId: estate.organizationId, streetId: street.id, number: 'House 25' } });
    const ola = await member('ola@emerald.test', 'Ola Oladimeji', estate.organizationId, 'resident', { houseId: house24.id });

    await patch('/api/profile', ola.token, { streetId: street.id, houseId: house25.id });
    expect((await inbox(estate.token))[0]).toMatchObject({
      type: 'change_request.pending',
      body: 'Ola Oladimeji asked to change their house.',
      data: { membershipId: ola.membershipId },
    });

    await patch(`/api/memberships/organization/${ola.membershipId}/change-request`, estate.token, { decision: 'approve' });
    expect((await inbox(ola.token))[0]).toMatchObject({ type: 'change_request.approved', title: 'Your change was approved' });
  });
});

// ===========================================================================
describe('school notifications', () => {
  it('keeps the parent informed from enrolment to pickup', async () => {
    const school = await organization('school', 'Apex Academy', 'admin@apex.test', 'school_admin');
    const schoolClass = await prisma.schoolClass.create({ data: { organizationId: school.organizationId, name: 'Primary 1' } });
    const parent = await member('parent@apex.test', 'Parent', school.organizationId, 'parent');
    const otherParent = await member('other@apex.test', 'Other Parent', school.organizationId, 'parent');
    const teacher = await member('teacher@apex.test', 'Teacher', school.organizationId, 'teacher', { classId: schoolClass.id });
    const security = await member('security@apex.test', 'Officer', school.organizationId, 'school_security');

    const child = (await post('/api/school/students', parent.token, { fullName: 'David Oladimeji', classId: schoolClass.id })).body.student;
    expect((await inbox(school.token))[0]).toMatchObject({
      type: 'student.pending',
      body: 'David Oladimeji was enrolled in Primary 1 and is waiting for your approval.',
      data: { studentId: child.id },
    });

    await patch(`/api/school-admin/students/${child.id}/status`, school.token, { status: 'active' });
    const pass = (
      await post('/api/school/pickup-passes', parent.token, {
        studentId: child.id,
        collectorName: 'Uncle John Doe',
        collectorPhone: '+2348039991111',
        relationship: 'uncle',
        ...window(),
      })
    ).body.pickupPass;
    await post(`/api/school/gate/students/${child.id}/check-in`, security.token);
    await post(`/api/school/gate/pickup-passes/${pass.id}/deny`, security.token, { reason: 'No ID' });
    await post(`/api/school/gate/students/${child.id}/release`, security.token, { pickupPassId: pass.id });
    await settle();

    const list = await inbox(parent.token);
    expect(list.map((item) => item.type)).toEqual(['student.released', 'pickup.refused', 'student.arrived', 'student.approved']);
    expect(list[0]).toMatchObject({
      title: 'David Oladimeji was picked up',
      body: 'David Oladimeji was released to Uncle John Doe (uncle).',
      organization: { name: 'Apex Academy' },
      data: { studentId: child.id, pickupPassId: pass.id },
    });
    expect(list[1]!.body).toBe('Uncle John Doe was not allowed to collect David Oladimeji: No ID');
    expect(list[2]!.title).toBe('David Oladimeji arrived at school');
    expect(pushedTo('student.released')).toEqual([parent.device]);

    // Nobody else's parent, and no staff, are told about this child.
    for (const person of [otherParent, teacher, security]) expect(await types(person.token)).toEqual([]);
  });

  it('says how a self-release student left, and alerts the whole school', async () => {
    const school = await organization('school', 'Apex Academy', 'admin@apex.test', 'school_admin');
    const schoolClass = await prisma.schoolClass.create({ data: { organizationId: school.organizationId, name: 'Primary 1' } });
    const parent = await member('parent@apex.test', 'Parent', school.organizationId, 'parent');
    const teacher = await member('teacher@apex.test', 'Teacher', school.organizationId, 'teacher', { classId: schoolClass.id });
    const security = await member('security@apex.test', 'Officer', school.organizationId, 'school_security');
    const child = (
      await post('/api/school/students', school.token, { fullName: 'Sarah', classId: schoolClass.id, parentMembershipId: parent.membershipId, releaseMode: 'school_bus' })
    ).body.student;

    await post(`/api/school/gate/students/${child.id}/check-in`, security.token);
    await post(`/api/school/gate/students/${child.id}/release`, security.token);
    expect((await inbox(parent.token))[0]).toMatchObject({ type: 'student.released', title: 'Sarah left school', body: 'Sarah left school (school bus).' });

    await post('/api/school/notices', teacher.token, { category: 'safety_alert', message: 'Early closure today at 12 noon.' });
    await settle();
    for (const person of [parent, security]) {
      expect((await inbox(person.token))[0]).toMatchObject({ type: 'alert.safety_alert', title: 'Safety Alert', body: 'Early closure today at 12 noon.' });
    }
    expect((await inbox(school.token))[0]).toMatchObject({ type: 'alert.safety_alert' });
    // The teacher who sent it is not notified of their own alert.
    expect(await types(teacher.token)).toEqual([]);
    expect(pushedTo('alert.safety_alert')).toEqual([school.device, parent.device, security.device].sort());
  });
});

// ===========================================================================
describe('event notifications', () => {
  it('tells an officer when they are moved to another event', async () => {
    const organizer = await organization('event', 'Royal Events', 'organizer@royal.test', 'event_organizer');
    const create = async (title: string) =>
      (await post('/api/event/events', organizer.token, { title, startsAt: new Date(Date.now() + 48 * HOUR).toISOString(), venue: 'Eko Hotels', capacity: 50 })).body.event.id as number;
    const gala = await create('Gala Night');
    const summit = await create('Developers Summit');
    const officer = await member('door@royal.test', 'Door Officer', organizer.organizationId, 'event_security', { eventId: gala });

    await patch(`/api/event-organizer/security/${officer.membershipId}`, organizer.token, { assignedGate: 'Gate B' });
    expect(await types(officer.token)).toEqual([]);

    await patch(`/api/event-organizer/security/${officer.membershipId}`, organizer.token, { eventId: summit });
    expect((await inbox(officer.token))[0]).toMatchObject({
      type: 'event.assigned',
      body: 'You are now on the security team for Developers Summit.',
      data: { eventId: summit },
    });
  });
});

// ===========================================================================
describe('the in-app list', () => {
  it('lists newest first with an unread count, and marks as read', async () => {
    const estate = await organization('estate', 'Emerald Court', 'admin@emerald.test', 'estate_admin');
    const ola = await member('ola@emerald.test', 'Ola', estate.organizationId, 'resident');
    const stranger = await member('stranger@emerald.test', 'Stranger', estate.organizationId, 'resident');
    await prisma.notification.createMany({
      data: Array.from({ length: 25 }, (_, n) => ({ userId: ola.userId, type: 'notice.posted', title: `Notice ${n + 1}`, body: 'Body', organizationId: estate.organizationId })),
    });
    await prisma.notification.create({ data: { userId: stranger.userId, type: 'notice.posted', title: 'Private to stranger', body: 'Body' } });

    const first = await get('/api/notifications', ola.token);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ unreadCount: 25, total: 25, page: 1, pageSize: 20 });
    expect(first.body.notifications).toHaveLength(20);
    expect(first.body.notifications[0].title).toBe('Notice 25');
    expect((await get('/api/notifications?page=2', ola.token)).body.notifications).toHaveLength(5);
    expect(JSON.stringify(first.body)).not.toContain('Private to stranger');
    expect((await get('/api/notifications/unread-count', ola.token)).body).toEqual({ unreadCount: 25 });

    const id: number = first.body.notifications[0].id;
    const read = await post(`/api/notifications/${id}/read`, ola.token);
    expect(read.body).toEqual({ id, read: true, unreadCount: 24 });
    // Reading it twice does not count twice.
    expect((await post(`/api/notifications/${id}/read`, ola.token)).body.unreadCount).toBe(24);
    expect((await get('/api/notifications?unread=true', ola.token)).body.total).toBe(24);

    // Someone else's notification cannot be read or marked.
    const theirs = await prisma.notification.findFirstOrThrow({ where: { userId: stranger.userId } });
    expect((await post(`/api/notifications/${theirs.id}/read`, ola.token)).status).toBe(404);
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: theirs.id } })).readAt).toBeNull();

    const all = await post('/api/notifications/read-all', ola.token);
    expect(all.body).toEqual({ marked: 24, unreadCount: 0 });
    expect((await get('/api/notifications/unread-count', ola.token)).body.unreadCount).toBe(0);
    // Marking mine as read left the stranger's untouched.
    expect((await get('/api/notifications/unread-count', stranger.token)).body.unreadCount).toBe(1);

    expect((await request(app).get('/api/notifications')).status).toBe(401);
    expect((await get('/api/notifications?unread=maybe', ola.token)).status).toBe(400);
  });
});
