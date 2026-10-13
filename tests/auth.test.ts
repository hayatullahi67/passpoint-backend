import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { hashPassword } from '../src/modules/auth/password.js';
import { auditTrail, resetDatabase } from './helpers.js';

const app = createApp();
const PASSWORD = 'correct horse battery';
const SUPER_ADMIN = { email: 'root@passpoint.test', password: 'super admin passphrase' };

beforeEach(async () => {
  await resetDatabase();
  await prisma.user.create({
    data: {
      fullName: 'Root',
      email: SUPER_ADMIN.email,
      passwordHash: await hashPassword(SUPER_ADMIN.password),
      isSuperAdmin: true,
    },
  });
});

afterAll(() => prisma.$disconnect());

// --- helpers ---------------------------------------------------------------

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const post = (path: string, body: object) => request(app).post(path).send(body);
const register = (body: object) => post('/api/auth/register', body);

const login = (identifier: string, password = PASSWORD) =>
  post('/api/auth/login', { identifier, password });

const person = (fullName: string, email: string, password = PASSWORD) => ({ fullName, email, password });

function registerEstateAdmin(email = 'sarah@estate.test', estateName = 'Emerald Court Estate') {
  return register({
    ...person('Sarah Jenkins', email),
    // Phone numbers are unique per person, so only the default admin gets this one.
    phone: email === 'sarah@estate.test' ? '+234 803 123 4567' : undefined,
    organizationType: 'estate',
    role: 'estate_admin',
    estateName,
    address: '1 Admiralty Way',
    city: 'Lagos',
    totalHouses: 120,
  });
}

function registerResident(
  place: { estateId: number; streetId: number; houseId: number },
  email = 'ola@resident.test',
  password = PASSWORD,
) {
  return register({
    ...person('Ola Oladimeji', email, password),
    organizationType: 'estate',
    role: 'resident',
    ...place,
  });
}

async function superAdminToken(): Promise<string> {
  const res = await login(SUPER_ADMIN.email, SUPER_ADMIN.password);
  expect(res.status).toBe(200);
  return res.body.accessToken;
}

async function activate(organizationId: number) {
  const res = await request(app)
    .patch(`/api/admin/organizations/${organizationId}/status`)
    .set(bearer(await superAdminToken()))
    .send({ status: 'active' });
  expect(res.status).toBe(200);
}

/** Registers an admin, has the super admin activate the organisation, and signs the admin in. */
async function activated(registered: request.Response, email: string) {
  expect(registered.status).toBe(201);
  const organizationId: number = registered.body.registration.organization.id;
  await activate(organizationId);
  const adminLogin = await login(email);
  return { organizationId, adminToken: adminLogin.body.accessToken as string };
}

const activeEstate = (email = 'sarah@estate.test', name = 'Emerald Court Estate') =>
  registerEstateAdmin(email, name).then((res) => activated(res, email));

/** An active estate that already has one street ("Block B") with houses 24 and 25. */
async function estateWithHouses(email = 'sarah@estate.test', name = 'Emerald Court Estate') {
  const estate = await activeEstate(email, name);
  const added = await request(app)
    .post('/api/estate-admin/streets')
    .set(bearer(estate.adminToken))
    .send({ name: 'Block B', houses: ['House 24', 'House 25'] });
  expect(added.status).toBe(201);
  const street = added.body.street;
  return {
    ...estate,
    streetId: street.id as number,
    houseId: street.houses[0].id as number,
    place: { estateId: estate.organizationId, streetId: street.id as number, houseId: street.houses[0].id as number },
  };
}

async function activeSchool(email = 'stella@school.test', schoolName = 'Excellent Glory School') {
  const registered = await register({
    ...person('Stella Adams', email),
    organizationType: 'school',
    role: 'school_admin',
    schoolName,
    schoolType: 'primary',
    location: '12 Unity Road, Ikeja',
  });
  const school = await activated(registered, email);
  const added = await request(app)
    .post('/api/school-admin/classes')
    .set(bearer(school.adminToken))
    .send({ classes: ['Primary 1', 'Primary 2'] });
  expect(added.status).toBe(201);
  return { ...school, classId: added.body.classes[0].id as number };
}

async function activeEvent(email = 'david@event.test', organizerName = 'Lagos Tech Summit') {
  const registered = await register({
    ...person('David Vance', email),
    organizationType: 'event',
    role: 'event_organizer',
    organizerName,
    description: 'Annual technology conference at Eko Hotels.',
  });
  const organizer = await activated(registered, email);
  // An organiser runs events; security staff register for one of them.
  const created = await request(app)
    .post('/api/event/events')
    .set(bearer(organizer.adminToken))
    .send({
      title: 'Developers Conference',
      type: 'conference',
      startsAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      venue: 'Eko Hotels, Victoria Island',
      capacity: 300,
    });
  expect(created.status).toBe(201);
  return { ...organizer, eventId: created.body.event.id as number };
}

// --- tests -----------------------------------------------------------------

describe('organisation catalogue', () => {
  it('serves the three fixed organisation types with their roles, and the school types', async () => {
    const res = await request(app).get('/api/meta/organization-types');
    expect(res.status).toBe(200);
    expect(res.body.organizationTypes.map((t: { key: string; id: number }) => [t.key, t.id])).toEqual([
      ['estate', 1],
      ['school', 2],
      ['event', 3],
    ]);
    const estate = res.body.organizationTypes[0];
    expect(estate.roles.map((r: { key: string }) => r.key)).toEqual(['estate_admin', 'resident', 'estate_security']);
    expect(estate.roles[0].createsOrganization).toBe(true);
    expect(res.body.schoolTypes).toEqual(['nursery', 'primary', 'secondary', 'other']);
  });
});

describe('sign-up: admins registering an organisation', () => {
  it('registers an estate with its name, address, city and total houses, pending activation', async () => {
    const res = await registerEstateAdmin();
    expect(res.status).toBe(201);
    expect(res.body.registration).toMatchObject({
      role: 'estate_admin',
      roleLabel: 'Estate Admin',
      status: 'pending',
      canEnter: false,
      organization: {
        name: 'Emerald Court Estate',
        type: 'estate',
        typeId: 1,
        status: 'pending',
        address: '1 Admiralty Way',
        city: 'Lagos',
        totalHouses: 120,
      },
    });
    expect(res.body.user).toEqual({
      id: expect.any(Number),
      fullName: 'Sarah Jenkins',
      email: 'sarah@estate.test',
      phone: '+2348031234567',
      isSuperAdmin: false,
      mustChangePassword: false,
      emailVerified: true,
      photoUrl: null,
    });
    expect(res.body.emailVerificationRequired).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain('passwordHash');

    const stored = await prisma.user.findUniqueOrThrow({ where: { email: 'sarah@estate.test' } });
    expect(stored.passwordHash).toMatch(/^\$argon2id\$v=19\$m=19456,p=1,t=2\$/);
    expect(stored.passwordHash).not.toContain(PASSWORD);
  });

  it('names each missing estate field', async () => {
    const res = await register({
      ...person('Sarah Jenkins', 'sarah@estate.test'),
      organizationType: 'estate',
      role: 'estate_admin',
      estateName: 'Emerald Court Estate',
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details.fields).toEqual({
      address: 'Estate address is required.',
      city: 'City or state is required.',
      totalHouses: 'Total number of houses is required.',
    });
    expect(await prisma.organization.count()).toBe(0);
  });

  it('registers a school with its type and location, including nursery and other', async () => {
    const school = (schoolType: string, email: string) =>
      register({
        ...person('Stella Adams', email),
        organizationType: 'school',
        role: 'school_admin',
        schoolName: `School ${schoolType}`,
        schoolType,
        location: '12 Unity Road, Ikeja',
      });

    const primary = await school('primary', 'a@school.test');
    expect(primary.status).toBe(201);
    expect(primary.body.registration.organization).toMatchObject({
      type: 'school',
      typeId: 2,
      schoolType: 'primary',
      address: '12 Unity Road, Ikeja',
      totalHouses: null,
    });

    expect((await school('nursery', 'b@school.test')).status).toBe(201);
    expect((await school('secondary', 'c@school.test')).status).toBe(201);
    expect((await school('other', 'd@school.test')).status).toBe(201);

    const unknown = await school('university', 'e@school.test');
    expect(unknown.status).toBe(400);
    expect(unknown.body.error.details.fields.schoolType).toBe('Select the school type.');
  });

  it('registers an event organizer with only a name and description', async () => {
    const res = await register({
      ...person('David Vance', 'david@event.test'),
      organizationType: 'event',
      role: 'event_organizer',
      organizerName: 'Lagos Tech Summit',
      description: 'Annual technology conference at Eko Hotels.',
    });
    expect(res.status).toBe(201);
    expect(res.body.registration.organization).toMatchObject({
      type: 'event',
      typeId: 3,
      name: 'Lagos Tech Summit',
      description: 'Annual technology conference at Eko Hotels.',
      address: null,
      city: null,
    });
  });

  it('rejects unknown fields, weak passwords and roles from the wrong organisation type', async () => {
    const base = {
      ...person('Mallory', 'mallory@test.test'),
      organizationType: 'estate',
      role: 'estate_admin',
      estateName: 'Mine',
      address: 'Somewhere',
      city: 'Lagos',
      totalHouses: 10,
    };

    const smuggled = await register({ ...base, isSuperAdmin: true });
    expect(smuggled.status).toBe(400);
    expect(smuggled.body.error.code).toBe('VALIDATION_ERROR');

    // Fields that belong to a different role are refused too.
    const mixed = await register({ ...base, schoolType: 'primary' });
    expect(mixed.body.error.code).toBe('VALIDATION_ERROR');

    const weak = await register({ ...base, password: 'password123' });
    expect(weak.status).toBe(400);
    expect(weak.body.error.code).toBe('WEAK_PASSWORD');

    const short = await register({ ...base, password: 'abc12' });
    expect(short.body.error.code).toBe('WEAK_PASSWORD');

    const wrongType = await register({ ...base, role: 'teacher' });
    expect(wrongType.status).toBe(400);
    expect(wrongType.body.error.code).toBe('ROLE_NOT_IN_ORGANIZATION_TYPE');

    const madeUp = await register({ ...base, role: 'super_admin' });
    expect(madeUp.body.error.code).toBe('VALIDATION_ERROR');

    const text = await register({ ...base, totalHouses: 'many' });
    expect(text.body.error.details.fields.totalHouses).toBeDefined();

    // Nothing was half-created along the way.
    expect(await prisma.user.count()).toBe(1);
    expect(await prisma.organization.count()).toBe(0);
  });

  it('refuses a phone number that already belongs to another account', async () => {
    await registerEstateAdmin();
    const res = await register({
      ...person('Someone Else', 'else@estate.test'),
      phone: '+2348031234567',
      organizationType: 'estate',
      role: 'estate_admin',
      estateName: 'Another Estate',
      address: '2 Road',
      city: 'Abuja',
      totalHouses: 5,
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('PHONE_IN_USE');
    expect(await prisma.organization.count()).toBe(1);
  });
});

describe('lists for the sign-up dropdowns', () => {
  it('lists only activated estates, then their streets, then the houses on a street', async () => {
    const pending = await registerEstateAdmin();
    const pendingId: number = pending.body.registration.organization.id;

    // Not activated yet: hidden everywhere.
    expect((await request(app).get('/api/estates')).body.estates).toEqual([]);
    expect((await request(app).get(`/api/estates/${pendingId}/streets`)).status).toBe(404);

    await activate(pendingId);
    const adminToken: string = (await login('sarah@estate.test')).body.accessToken;
    const added = await request(app)
      .post('/api/estate-admin/streets')
      .set(bearer(adminToken))
      .send({ name: 'Block B', houses: ['House 24', 'House 25'] });
    const streetId: number = added.body.street.id;

    const estates = await request(app).get('/api/estates').query({ search: 'emer' });
    expect(estates.body).toEqual({
      estates: [{ id: pendingId, name: 'Emerald Court Estate', address: '1 Admiralty Way', city: 'Lagos' }],
      page: 1,
      pageSize: 20,
      total: 1,
    });
    expect((await request(app).get('/api/estates').query({ search: 'zzz' })).body.estates).toEqual([]);

    const streets = await request(app).get(`/api/estates/${pendingId}/streets`);
    expect(streets.body.streets).toEqual([{ id: streetId, name: 'Block B', houseCount: 2 }]);

    const houses = await request(app).get(`/api/estates/${pendingId}/streets/${streetId}/houses`);
    expect(houses.status).toBe(200);
    expect(houses.body.street).toEqual({ id: streetId, name: 'Block B' });
    expect(houses.body.houses.map((h: { number: string }) => h.number)).toEqual(['House 24', 'House 25']);

    // A street cannot be read through a different estate's address.
    const other = await activeEstate('david@estate.test', 'Palm Grove Estate');
    const crossed = await request(app).get(`/api/estates/${other.organizationId}/streets/${streetId}/houses`);
    expect(crossed.status).toBe(404);

    expect((await request(app).get('/api/estates/abc/streets')).status).toBe(400);
  });

  it('lists schools with their classes, and events', async () => {
    const school = await activeSchool();
    const event = await activeEvent();

    const schools = await request(app).get('/api/schools');
    expect(schools.body.schools).toEqual([
      { id: school.organizationId, name: 'Excellent Glory School', schoolType: 'primary', location: '12 Unity Road, Ikeja' },
    ]);

    const classes = await request(app).get(`/api/schools/${school.organizationId}/classes`);
    expect(classes.body.classes.map((c: { name: string }) => c.name)).toEqual(['Primary 1', 'Primary 2']);

    const events = await request(app).get('/api/events');
    expect(events.body.events).toEqual([
      {
        id: event.eventId,
        title: 'Developers Conference',
        type: 'conference',
        startsAt: expect.any(String),
        venue: 'Eko Hotels, Victoria Island',
        organizer: { id: event.organizationId, name: 'Lagos Tech Summit' },
      },
    ]);
    expect((await request(app).get('/api/events').query({ search: 'lagos tech' })).body.total).toBe(1);
    expect((await request(app).get('/api/events').query({ search: 'wedding' })).body.total).toBe(0);

    // Each list only contains its own kind, and ids do not cross over.
    expect((await request(app).get('/api/estates')).body.estates).toEqual([]);
    expect((await request(app).get(`/api/schools/${event.organizationId}/classes`)).status).toBe(404);
  });
});

describe('sign-up: members joining an organisation', () => {
  it('checks that a resident\'s estate, street and house all belong together', async () => {
    const mine = await estateWithHouses();
    const other = await estateWithHouses('david@estate.test', 'Palm Grove Estate');

    const secondStreet = await request(app)
      .post('/api/estate-admin/streets')
      .set(bearer(mine.adminToken))
      .send({ name: 'Block C', houses: ['House 1'] });
    const blockC = secondStreet.body.street;

    // A house from another estate.
    const foreignHouse = await registerResident({ ...mine.place, houseId: other.houseId });
    expect(foreignHouse.status).toBe(400);
    expect(foreignHouse.body.error.code).toBe('HOUSE_NOT_IN_ESTATE');

    // A real house in my estate, but not on the street that was picked.
    const wrongStreet = await registerResident({ ...mine.place, houseId: blockC.houses[0].id });
    expect(wrongStreet.body.error.code).toBe('HOUSE_NOT_IN_ESTATE');

    // A street from another estate.
    const foreignStreet = await registerResident({ ...mine.place, streetId: other.streetId });
    expect(foreignStreet.body.error.code).toBe('HOUSE_NOT_IN_ESTATE');

    // An estate that does not exist.
    expect((await registerResident({ ...mine.place, estateId: 999_999 })).status).toBe(404);

    // Missing picks are named.
    const missing = await register({
      ...person('Ola Oladimeji', 'ola@resident.test'),
      organizationType: 'estate',
      role: 'resident',
      estateId: mine.organizationId,
    });
    expect(missing.body.error.details.fields).toEqual({
      streetId: 'Select your street.',
      houseId: 'Select your house.',
    });

    // None of those attempts left an account behind.
    expect(await prisma.user.count({ where: { email: 'ola@resident.test' } })).toBe(0);

    const joined = await registerResident(mine.place);
    expect(joined.status).toBe(201);
    expect(joined.body.registration).toMatchObject({
      role: 'resident',
      status: 'pending',
      organization: { id: mine.organizationId, name: 'Emerald Court Estate' },
      house: { id: mine.houseId, number: 'House 24', street: { id: mine.streetId, name: 'Block B' } },
      class: null,
    });
  });

  it('will not let anyone join an estate that is not activated yet', async () => {
    const pending = await registerEstateAdmin();
    const estateId: number = pending.body.registration.organization.id;
    const res = await register({
      ...person('Officer Mike', 'mike@security.test'),
      organizationType: 'estate',
      role: 'estate_security',
      estateId,
    });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('ORGANIZATION_NOT_FOUND');
  });

  it('lets estate security join with just the estate and their own name', async () => {
    const estate = await activeEstate();
    const res = await register({
      ...person('Officer Mike Johnson', 'mike@security.test'),
      organizationType: 'estate',
      role: 'estate_security',
      estateId: estate.organizationId,
    });
    expect(res.status).toBe(201);
    expect(res.body.user.fullName).toBe('Officer Mike Johnson');
    expect(res.body.registration).toMatchObject({ role: 'estate_security', roleLabel: 'Estate Security', house: null });
  });

  it('checks that a teacher\'s class belongs to the chosen school', async () => {
    const school = await activeSchool();
    const other = await activeSchool('jane@school.test', 'Brookside School');
    const teacher = (classId: number) =>
      register({
        ...person('Michael Johnson', 'michael@teacher.test'),
        organizationType: 'school',
        role: 'teacher',
        schoolId: school.organizationId,
        classId,
      });

    const foreign = await teacher(other.classId);
    expect(foreign.status).toBe(400);
    expect(foreign.body.error.code).toBe('CLASS_NOT_IN_SCHOOL');

    const joined = await teacher(school.classId);
    expect(joined.status).toBe(201);
    expect(joined.body.registration).toMatchObject({
      role: 'teacher',
      class: { id: school.classId, name: 'Primary 1' },
      organization: { name: 'Excellent Glory School', schoolType: 'primary' },
    });

    const security = await register({
      ...person('Officer David', 'david@security.test'),
      organizationType: 'school',
      role: 'school_security',
      schoolId: school.organizationId,
    });
    expect(security.status).toBe(201);
  });

  it('lets event security join an event, and never an estate through the event field', async () => {
    const event = await activeEvent();
    const estate = await activeEstate();
    const security = (eventId: number) =>
      register({
        ...person('Officer Sam Okon', 'sam@security.test'),
        organizationType: 'event',
        role: 'event_security',
        eventId,
      });

    // The id must be a real event; an estate existing does not make one.
    expect(estate.organizationId).toBeGreaterThan(0);
    expect((await security(999_999)).status).toBe(404);
    expect((await security(999_999)).body.error.code).toBe('EVENT_NOT_FOUND');

    const joined = await security(event.eventId);
    expect(joined.status).toBe(201);
    expect(joined.body.registration).toMatchObject({
      role: 'event_security',
      status: 'pending',
      organization: { type: 'event', name: 'Lagos Tech Summit' },
      event: { id: event.eventId, title: 'Developers Conference', venue: 'Eko Hotels, Victoria Island' },
    });

    // A cancelled event is closed to new staff.
    await request(app).patch(`/api/event/events/${event.eventId}`).set(bearer(event.adminToken)).send({ status: 'cancelled' });
    const late = await register({
      ...person('Officer Late', 'late@security.test'),
      organizationType: 'event',
      role: 'event_security',
      eventId: event.eventId,
    });
    expect(late.status).toBe(404);
    expect((await request(app).get('/api/events')).body.events).toEqual([]);
  });

  it('adds a registration to an existing account only with that account\'s password', async () => {
    const estate = await estateWithHouses();

    const wrong = await registerResident(estate.place, 'sarah@estate.test', 'not the right password');
    expect(wrong.status).toBe(409);
    expect(wrong.body.error.code).toBe('ACCOUNT_EXISTS');

    const right = await registerResident(estate.place, 'sarah@estate.test');
    expect(right.status).toBe(201);
    expect(right.body.memberships).toHaveLength(2);
    expect(await prisma.user.count({ where: { email: 'sarah@estate.test' } })).toBe(1);

    const again = await registerResident(estate.place, 'sarah@estate.test');
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('ALREADY_REGISTERED');
  });
});

describe('admins managing their lists', () => {
  it('lets an estate admin add streets and houses, skipping duplicates', async () => {
    const estate = await estateWithHouses();

    const duplicateStreet = await request(app)
      .post('/api/estate-admin/streets')
      .set(bearer(estate.adminToken))
      .send({ name: 'Block B' });
    expect(duplicateStreet.status).toBe(409);
    expect(duplicateStreet.body.error.code).toBe('STREET_EXISTS');

    const more = await request(app)
      .post(`/api/estate-admin/streets/${estate.streetId}/houses`)
      .set(bearer(estate.adminToken))
      .send({ houses: ['House 25', 'House 26', ' House 27 '] });
    expect(more.status).toBe(201);
    expect(more.body).toMatchObject({ added: 2, skipped: 1 });
    expect(more.body.houses.map((h: { number: string }) => h.number)).toEqual([
      'House 24',
      'House 25',
      'House 26',
      'House 27',
    ]);

    const overview = await request(app).get('/api/estate-admin/streets').set(bearer(estate.adminToken));
    expect(overview.body.streets).toHaveLength(1);
    expect(overview.body.streets[0].houses[0]).toEqual({ id: estate.houseId, number: 'House 24', residentCount: 0 });
  });

  it('keeps one estate admin out of another estate, and members out of admin routes', async () => {
    const mine = await estateWithHouses();
    const other = await activeEstate('david@estate.test', 'Palm Grove Estate');

    const intruder = await request(app)
      .post(`/api/estate-admin/streets/${mine.streetId}/houses`)
      .set(bearer(other.adminToken))
      .send({ houses: ['Fake House'] });
    expect(intruder.status).toBe(404);
    expect((await request(app).delete(`/api/estate-admin/houses/${mine.houseId}`).set(bearer(other.adminToken))).status).toBe(404);
    expect(await prisma.house.count({ where: { number: 'Fake House' } })).toBe(0);

    // The other admin's own list is empty: they see nothing of mine.
    const theirs = await request(app).get('/api/estate-admin/streets').set(bearer(other.adminToken));
    expect(theirs.body.streets).toEqual([]);

    // A school admin is not an estate admin.
    const school = await activeSchool();
    const wrongRole = await request(app).get('/api/estate-admin/streets').set(bearer(school.adminToken));
    expect(wrongRole.status).toBe(403);
    expect(wrongRole.body.error.code).toBe('INSUFFICIENT_ROLE');

    expect((await request(app).get('/api/estate-admin/streets')).status).toBe(401);
  });

  it('will not delete a house or class that people are registered to', async () => {
    const estate = await estateWithHouses();
    await registerResident(estate.place);

    const inUse = await request(app).delete(`/api/estate-admin/houses/${estate.houseId}`).set(bearer(estate.adminToken));
    expect(inUse.status).toBe(409);
    expect(inUse.body.error.code).toBe('HOUSE_IN_USE');
    expect((await request(app).delete(`/api/estate-admin/streets/${estate.streetId}`).set(bearer(estate.adminToken))).status).toBe(409);

    const overview = await request(app).get('/api/estate-admin/streets').set(bearer(estate.adminToken));
    const emptyHouse = overview.body.streets[0].houses.find((h: { number: string }) => h.number === 'House 25');
    expect((await request(app).delete(`/api/estate-admin/houses/${emptyHouse.id}`).set(bearer(estate.adminToken))).status).toBe(204);

    const school = await activeSchool();
    await register({
      ...person('Michael Johnson', 'michael@teacher.test'),
      organizationType: 'school',
      role: 'teacher',
      schoolId: school.organizationId,
      classId: school.classId,
    });
    const classInUse = await request(app).delete(`/api/school-admin/classes/${school.classId}`).set(bearer(school.adminToken));
    expect(classInUse.status).toBe(409);
  });
});

describe('sign-in', () => {
  it('gives the same answer for a wrong password and an unknown account', async () => {
    await registerEstateAdmin();
    const wrongPassword = await login('sarah@estate.test', 'wrong password here');
    const unknownUser = await login('nobody@estate.test', 'wrong password here');

    expect(wrongPassword.status).toBe(401);
    expect(unknownUser.status).toBe(401);
    expect(wrongPassword.body).toEqual(unknownUser.body);
    expect(wrongPassword.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('locks an identifier after repeated failures, even for the correct password', async () => {
    await registerEstateAdmin();
    for (let attempt = 0; attempt < 3; attempt++) {
      expect((await login('sarah@estate.test', 'guess number ' + attempt)).status).toBe(401);
    }

    const locked = await login('sarah@estate.test');
    expect(locked.status).toBe(429);
    expect(locked.body.error.code).toBe('TOO_MANY_ATTEMPTS');
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);

    // Unknown accounts lock the same way, so lockouts reveal nothing.
    for (let attempt = 0; attempt < 3; attempt++) await login('ghost@estate.test', 'guess ' + attempt + ' xx');
    expect((await login('ghost@estate.test', 'anything at all')).status).toBe(429);

    // A different account is unaffected.
    expect((await login(SUPER_ADMIN.email, SUPER_ADMIN.password)).status).toBe(200);
  });

  it('signs in by phone number as well as email', async () => {
    await registerEstateAdmin();
    const res = await login('+234 803 123 4567');
    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe('sarah@estate.test');
  });

  it('enters the only account directly and routes by role and organisation', async () => {
    const { organizationId } = await activeEstate();
    const res = await login('SARAH@estate.test');

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.memberships).toHaveLength(1);
    expect(res.body.activeMembership).toMatchObject({
      role: 'estate_admin',
      canEnter: true,
      organization: { id: organizationId, type: 'estate' },
    });

    const claims = jwt.decode(res.body.accessToken) as Record<string, unknown>;
    expect(claims).toMatchObject({ oid: organizationId, otype: 'estate', role: 'estate_admin' });
    expect(claims['exp']).toBeDefined();
    expect(JSON.stringify(claims)).not.toContain('estate.test');
  });

  it('makes a user with several accounts choose one, and lets them switch', async () => {
    const first = await activeEstate('sarah@estate.test', 'Emerald Court Estate');
    const second = await estateWithHouses('david@estate.test', 'Palm Grove Estate');

    // Sarah also registers as a resident of the second estate, and is approved there.
    const joined = await registerResident(second.place, 'sarah@estate.test');
    const residentMembershipId: number = joined.body.registration.id;
    const approved = await request(app)
      .patch(`/api/memberships/organization/${residentMembershipId}`)
      .set(bearer(second.adminToken))
      .send({ status: 'active' });
    expect(approved.status).toBe(200);

    const res = await login('sarah@estate.test');
    expect(res.body.memberships).toHaveLength(2);
    expect(res.body.activeMembership).toBeNull();
    expect(jwt.decode(res.body.accessToken)).not.toHaveProperty('role');

    // Without choosing, organisation routes are closed.
    const early = await request(app).get('/api/memberships/organization').set(bearer(res.body.accessToken));
    expect(early.status).toBe(403);
    expect(early.body.error.code).toBe('NO_ACCOUNT_SELECTED');

    const asResident = await request(app)
      .post('/api/auth/select-membership')
      .set(bearer(res.body.accessToken))
      .send({ membershipId: residentMembershipId });
    expect(asResident.status).toBe(200);
    expect(asResident.body.activeMembership).toMatchObject({
      role: 'resident',
      organization: { id: second.organizationId, name: 'Palm Grove Estate' },
      house: { number: 'House 24' },
    });

    // A resident cannot use admin-only routes.
    const denied = await request(app).get('/api/memberships/organization').set(bearer(asResident.body.accessToken));
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('INSUFFICIENT_ROLE');
    expect((await request(app).get('/api/estate-admin/streets').set(bearer(asResident.body.accessToken))).status).toBe(403);

    // Switch to the admin account of the first estate.
    const adminMembership = res.body.memberships.find((m: { role: string }) => m.role === 'estate_admin');
    const asAdmin = await request(app)
      .post('/api/auth/select-membership')
      .set(bearer(asResident.body.accessToken))
      .send({ membershipId: adminMembership.id });
    expect(asAdmin.status).toBe(200);
    expect(asAdmin.body.activeMembership.organization.id).toBe(first.organizationId);

    // Choosing a membership replaced the refresh token; the old one is dead.
    const stale = await post('/api/auth/refresh', { refreshToken: res.body.refreshToken });
    expect(stale.status).toBe(401);
  });
});

describe('profile', () => {
  it('returns the signed-in user, the account in use and all their accounts', async () => {
    const estate = await estateWithHouses();
    const joined = await registerResident(estate.place);
    await request(app)
      .patch(`/api/memberships/organization/${joined.body.registration.id}`)
      .set(bearer(estate.adminToken))
      .send({ status: 'active' });
    const session = await login('ola@resident.test');

    const res = await request(app).get('/api/profile').set(bearer(session.body.accessToken));
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.user).toEqual({
      id: expect.any(Number),
      fullName: 'Ola Oladimeji',
      email: 'ola@resident.test',
      phone: null,
      isSuperAdmin: false,
      mustChangePassword: false,
      emailVerified: true,
      photoUrl: null,
      memberSince: expect.any(String),
      lastLoginAt: expect.any(String),
    });
    expect(res.body.activeMembership).toMatchObject({
      role: 'resident',
      roleLabel: 'Estate Resident',
      status: 'active',
      canEnter: true,
      organization: {
        id: estate.organizationId,
        type: 'estate',
        name: 'Emerald Court Estate',
        address: '1 Admiralty Way',
        city: 'Lagos',
        totalHouses: 120,
      },
      house: { number: 'House 24', street: { name: 'Block B' } },
    });
    expect(res.body.memberships).toHaveLength(1);
    expect(JSON.stringify(res.body)).not.toContain('passwordHash');

    expect((await request(app).get('/api/profile')).status).toBe(401);
    expect((await request(app).get('/api/profile').set(bearer('not-a-token'))).status).toBe(401);
  });
});

describe('editing the profile', () => {
  const patchProfile = (token: string, body: object) =>
    request(app).patch('/api/profile').set(bearer(token)).send(body);
  const changePassword = (token: string, body: object) =>
    request(app).post('/api/profile/change-password').set(bearer(token)).send(body);
  const changeEmail = (token: string, body: object) =>
    request(app).post('/api/profile/change-email').set(bearer(token)).send(body);

  it('changes the name and phone, and nothing else', async () => {
    const { adminToken } = await activeEstate();

    const renamed = await patchProfile(adminToken, { fullName: '  Sarah J. Okafor ', phone: '0809 555 1234' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.user).toMatchObject({ fullName: 'Sarah J. Okafor', phone: '08095551234', email: 'sarah@estate.test' });
    expect(renamed.body.memberships).toHaveLength(1);

    // Only one field: the other is left as it was. Null removes the phone.
    const cleared = await patchProfile(adminToken, { phone: null });
    expect(cleared.body.user).toMatchObject({ fullName: 'Sarah J. Okafor', phone: null });

    // Fields that are not editable here are refused outright.
    for (const body of [{ email: 'new@estate.test' }, { isSuperAdmin: true }, { status: 'active' }, {}]) {
      const res = await patchProfile(adminToken, body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    const unchanged = await prisma.user.findUniqueOrThrow({ where: { email: 'sarah@estate.test' } });
    expect(unchanged.isSuperAdmin).toBe(false);

    expect((await request(app).patch('/api/profile').send({ fullName: 'No Token' })).status).toBe(401);
  });

  it('lets an estate admin edit the estate, and only the estate', async () => {
    const { adminToken, organizationId } = await activeEstate();

    const res = await patchProfile(adminToken, {
      fullName: 'Sarah Okafor',
      estateName: 'Emerald Court Estate Phase 2',
      city: 'Lekki, Lagos',
      totalHouses: 200,
    });
    expect(res.status).toBe(200);
    expect(res.body.user.fullName).toBe('Sarah Okafor');
    expect(res.body.activeMembership.organization).toMatchObject({
      id: organizationId,
      name: 'Emerald Court Estate Phase 2',
      address: '1 Admiralty Way',
      city: 'Lekki, Lagos',
      totalHouses: 200,
      status: 'active',
    });

    // The new name is what people now see when they sign up.
    const estates = await request(app).get('/api/estates');
    expect(estates.body.estates[0].name).toBe('Emerald Court Estate Phase 2');

    const trail = await auditTrail('account.profile_updated', 'renamed');
    expect(JSON.parse(trail.metadata!).renamed).toEqual({
      from: 'Emerald Court Estate',
      to: 'Emerald Court Estate Phase 2',
    });

    // School and event fields mean nothing to an estate admin.
    for (const body of [{ schoolName: 'X School' }, { schoolType: 'primary' }, { organizerName: 'X' }, { houseId: 1, streetId: 1 }, { classId: 1 }]) {
      const wrong = await patchProfile(adminToken, body);
      expect(wrong.status).toBe(400);
      expect(wrong.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect((await patchProfile(adminToken, { totalHouses: 0 })).status).toBe(400);
  });

  it('lets a school admin and an event organizer edit their own details', async () => {
    const school = await activeSchool();
    const edited = await patchProfile(school.adminToken, {
      schoolName: 'Excellent Glory College',
      schoolType: 'secondary',
      location: '40 College Road, Ikeja',
    });
    expect(edited.status).toBe(200);
    expect(edited.body.activeMembership.organization).toMatchObject({
      name: 'Excellent Glory College',
      schoolType: 'secondary',
      address: '40 College Road, Ikeja',
    });
    expect((await patchProfile(school.adminToken, { schoolType: 'university' })).status).toBe(400);
    expect((await patchProfile(school.adminToken, { estateName: 'Nope' })).status).toBe(400);

    const event = await activeEvent();
    const eventEdit = await patchProfile(event.adminToken, { description: 'Now a three-day conference.' });
    expect(eventEdit.body.activeMembership.organization).toMatchObject({
      name: 'Lagos Tech Summit',
      description: 'Now a three-day conference.',
    });

    // Each admin only ever changed their own organisation.
    const names = (await prisma.organization.findMany({ orderBy: { id: 'asc' } })).map((o) => o.name);
    expect(names).toEqual(['Excellent Glory College', 'Lagos Tech Summit']);
  });

  it('sends a resident\'s house change to the estate admin, keeping the old house until approved', async () => {
    const estate = await estateWithHouses();
    const other = await estateWithHouses('david@estate.test', 'Palm Grove Estate');
    const joined = await registerResident(estate.place);
    const membershipId: number = joined.body.registration.id;
    await request(app)
      .patch(`/api/memberships/organization/${membershipId}`)
      .set(bearer(estate.adminToken))
      .send({ status: 'active' });
    const resident: string = (await login('ola@resident.test')).body.accessToken;

    const overview = await request(app).get('/api/estate-admin/streets').set(bearer(estate.adminToken));
    const house25: number = overview.body.streets[0].houses.find((h: { number: string }) => h.number === 'House 25').id;

    // A resident cannot edit the estate itself, or pick a house in another estate.
    expect((await patchProfile(resident, { estateName: 'My Estate Now' })).status).toBe(400);
    expect((await patchProfile(resident, { houseId: house25 })).body.error.details.fields.streetId).toBe('Select your street.');
    const foreign = await patchProfile(resident, { streetId: other.streetId, houseId: other.houseId });
    expect(foreign.status).toBe(400);
    expect(foreign.body.error.code).toBe('HOUSE_NOT_IN_ESTATE');

    const asked = await patchProfile(resident, { streetId: estate.streetId, houseId: house25 });
    expect(asked.status).toBe(200);
    expect(asked.body.message).toBe('Your house change was sent to your estate admin for approval.');
    expect(asked.body.activeMembership.house.number).toBe('House 24');
    expect(asked.body.activeMembership.pendingChange.house).toMatchObject({ number: 'House 25', street: { name: 'Block B' } });

    // Another estate's admin can neither see nor decide it.
    const outsiderList = await request(app).get('/api/memberships/organization/change-requests').set(bearer(other.adminToken));
    expect(outsiderList.body.changeRequests).toEqual([]);
    const outsider = await request(app)
      .patch(`/api/memberships/organization/${membershipId}/change-request`)
      .set(bearer(other.adminToken))
      .send({ decision: 'approve' });
    expect(outsider.status).toBe(404);
    // Nor can the resident approve their own request.
    const self = await request(app)
      .patch(`/api/memberships/organization/${membershipId}/change-request`)
      .set(bearer(resident))
      .send({ decision: 'approve' });
    expect(self.status).toBe(403);

    const queue = await request(app).get('/api/memberships/organization/change-requests').set(bearer(estate.adminToken));
    expect(queue.body.changeRequests).toHaveLength(1);
    expect(queue.body.changeRequests[0]).toMatchObject({
      membershipId,
      role: 'resident',
      user: { fullName: 'Ola Oladimeji' },
      current: { house: { number: 'House 24' } },
      requested: { house: { number: 'House 25' } },
    });

    // Rejected: nothing moves and the request is cleared.
    const rejected = await request(app)
      .patch(`/api/memberships/organization/${membershipId}/change-request`)
      .set(bearer(estate.adminToken))
      .send({ decision: 'reject' });
    expect(rejected.body).toEqual({ membershipId, decision: 'rejected' });
    let profile = await request(app).get('/api/profile').set(bearer(resident));
    expect(profile.body.activeMembership).toMatchObject({ house: { number: 'House 24' }, pendingChange: null });

    // Asked again and approved: the house changes.
    await patchProfile(resident, { streetId: estate.streetId, houseId: house25 });
    const approved = await request(app)
      .patch(`/api/memberships/organization/${membershipId}/change-request`)
      .set(bearer(estate.adminToken))
      .send({ decision: 'approve' });
    expect(approved.body).toEqual({ membershipId, decision: 'approved' });
    profile = await request(app).get('/api/profile').set(bearer(resident));
    expect(profile.body.activeMembership).toMatchObject({ house: { number: 'House 25' }, pendingChange: null });

    // Deciding twice finds nothing left to decide.
    const again = await request(app)
      .patch(`/api/memberships/organization/${membershipId}/change-request`)
      .set(bearer(estate.adminToken))
      .send({ decision: 'approve' });
    expect(again.status).toBe(404);
  });

  it('sends a teacher\'s class change to the school admin', async () => {
    const school = await activeSchool();
    const other = await activeSchool('jane@school.test', 'Brookside School');
    const joined = await register({
      ...person('Michael Johnson', 'michael@teacher.test'),
      organizationType: 'school',
      role: 'teacher',
      schoolId: school.organizationId,
      classId: school.classId,
    });
    const membershipId: number = joined.body.registration.id;
    await request(app)
      .patch(`/api/memberships/organization/${membershipId}`)
      .set(bearer(school.adminToken))
      .send({ status: 'active' });
    const teacher: string = (await login('michael@teacher.test')).body.accessToken;

    const classes = await request(app).get(`/api/schools/${school.organizationId}/classes`);
    const primary2: number = classes.body.classes.find((c: { name: string }) => c.name === 'Primary 2').id;

    expect((await patchProfile(teacher, { classId: other.classId })).body.error.code).toBe('CLASS_NOT_IN_SCHOOL');
    expect((await patchProfile(teacher, { schoolName: 'Mine' })).status).toBe(400);

    const asked = await patchProfile(teacher, { classId: primary2 });
    expect(asked.body.message).toBe('Your class change was sent to your school admin for approval.');
    expect(asked.body.activeMembership).toMatchObject({ class: { name: 'Primary 1' }, pendingChange: { class: { name: 'Primary 2' } } });

    await request(app)
      .patch(`/api/memberships/organization/${membershipId}/change-request`)
      .set(bearer(school.adminToken))
      .send({ decision: 'approve' });
    const profile = await request(app).get('/api/profile').set(bearer(teacher));
    expect(profile.body.activeMembership).toMatchObject({ class: { name: 'Primary 2' }, pendingChange: null });
  });

  it('limits security staff, and anyone who has not chosen an account, to name and phone', async () => {
    const estate = await activeEstate();
    const joined = await register({
      ...person('Officer Mike Johnson', 'mike@security.test'),
      organizationType: 'estate',
      role: 'estate_security',
      estateId: estate.organizationId,
    });
    await request(app)
      .patch(`/api/memberships/organization/${joined.body.registration.id}`)
      .set(bearer(estate.adminToken))
      .send({ status: 'active' });
    const officer: string = (await login('mike@security.test')).body.accessToken;

    const renamed = await patchProfile(officer, { fullName: 'Officer Michael Johnson' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.user.fullName).toBe('Officer Michael Johnson');
    expect((await patchProfile(officer, { estateName: 'Hijacked' })).status).toBe(400);
    expect((await patchProfile(officer, { streetId: 1, houseId: 1 })).status).toBe(400);

    // The super admin has no organisation account, so only personal fields apply.
    const root = await superAdminToken();
    expect((await patchProfile(root, { fullName: 'Root Admin' })).status).toBe(200);
    expect((await patchProfile(root, { estateName: 'Anything' })).status).toBe(400);
    expect((await prisma.organization.findFirstOrThrow()).name).toBe('Emerald Court Estate');
  });

  it('stops an admin editing once their organisation is suspended', async () => {
    const { adminToken, organizationId } = await activeEstate();
    await request(app)
      .patch(`/api/admin/organizations/${organizationId}/status`)
      .set(bearer(await superAdminToken()))
      .send({ status: 'suspended' });

    // Suspending the organisation signs its members out.
    const res = await patchProfile(adminToken, { estateName: 'Renamed While Suspended' });
    expect(res.status).toBe(401);
    expect((await prisma.organization.findUniqueOrThrow({ where: { id: organizationId } })).name).toBe('Emerald Court Estate');
  });

  it('will not take a phone number that belongs to someone else', async () => {
    const first = await activeEstate();
    await registerEstateAdmin('david@estate.test', 'Palm Grove Estate');
    await patchProfile(first.adminToken, { phone: '+2348030000001' });

    const other = await login('david@estate.test');
    const taken = await patchProfile(other.body.accessToken, { phone: '+234 803 000 0001' });
    expect(taken.status).toBe(409);
    expect(taken.body.error.code).toBe('PHONE_IN_USE');
  });

  it('changes the password only with the current one, and signs other devices out', async () => {
    await activeEstate();
    const phone = await login('sarah@estate.test');
    const laptop = await login('sarah@estate.test');
    const NEW_PASSWORD = 'a brand new passphrase';

    const wrong = await changePassword(phone.body.accessToken, { currentPassword: 'not my password', newPassword: NEW_PASSWORD });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.code).toBe('INCORRECT_PASSWORD');

    const weak = await changePassword(phone.body.accessToken, { currentPassword: PASSWORD, newPassword: 'password123' });
    expect(weak.body.error.code).toBe('WEAK_PASSWORD');

    const same = await changePassword(phone.body.accessToken, { currentPassword: PASSWORD, newPassword: PASSWORD });
    expect(same.body.error.code).toBe('SAME_PASSWORD');

    // Still the old password after all those refusals.
    expect((await login('sarah@estate.test')).status).toBe(200);

    const changed = await changePassword(phone.body.accessToken, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    expect(changed.status).toBe(200);
    expect(changed.body.otherSessionsEnded).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(changed.body)).not.toContain(NEW_PASSWORD);

    expect((await login('sarah@estate.test', PASSWORD)).status).toBe(401);
    expect((await login('sarah@estate.test', NEW_PASSWORD)).status).toBe(200);

    // The device that made the change stays signed in; the other one does not.
    expect((await post('/api/auth/refresh', { refreshToken: phone.body.refreshToken })).status).toBe(200);
    expect((await post('/api/auth/refresh', { refreshToken: laptop.body.refreshToken })).status).toBe(401);

    const stored = await prisma.user.findUniqueOrThrow({ where: { email: 'sarah@estate.test' } });
    expect(stored.passwordHash).toMatch(/^\$argon2id\$/);
  });

  it('locks password guessing through the change-password route too', async () => {
    const { adminToken } = await activeEstate();
    for (let attempt = 0; attempt < 3; attempt++) {
      await changePassword(adminToken, { currentPassword: 'guess ' + attempt + ' guess', newPassword: 'whatever new pass' });
    }
    const locked = await changePassword(adminToken, { currentPassword: PASSWORD, newPassword: 'whatever new pass' });
    expect(locked.status).toBe(429);
    // Guesses made inside a session are counted apart from sign-in, so the owner can still sign in.
    expect((await login('sarah@estate.test')).status).toBe(200);
  });

  it('changes the sign-in email with the current password, keeping every account', async () => {
    const { adminToken, organizationId } = await activeEstate();
    await registerEstateAdmin('david@estate.test', 'Palm Grove Estate');

    const noPassword = await changeEmail(adminToken, { newEmail: 'sarah.new@estate.test', currentPassword: 'not my password' });
    expect(noPassword.status).toBe(400);
    expect(noPassword.body.error.code).toBe('INCORRECT_PASSWORD');

    const taken = await changeEmail(adminToken, { newEmail: 'DAVID@estate.test', currentPassword: PASSWORD });
    expect(taken.status).toBe(409);
    expect(taken.body.error.code).toBe('EMAIL_IN_USE');

    const invalid = await changeEmail(adminToken, { newEmail: 'not-an-email', currentPassword: PASSWORD });
    expect(invalid.body.error.details.fields.newEmail).toBe('Enter a valid email address.');

    const same = await changeEmail(adminToken, { newEmail: 'sarah@estate.test', currentPassword: PASSWORD });
    expect(same.body.error.code).toBe('SAME_EMAIL');

    const changed = await changeEmail(adminToken, { newEmail: ' Sarah.New@Estate.test ', currentPassword: PASSWORD });
    expect(changed.status).toBe(200);
    expect(changed.body.user.email).toBe('sarah.new@estate.test');

    // The old address no longer signs in; the new one does, into the same estate.
    expect((await login('sarah@estate.test')).status).toBe(401);
    const session = await login('sarah.new@estate.test');
    expect(session.status).toBe(200);
    expect(session.body.activeMembership).toMatchObject({ role: 'estate_admin', organization: { id: organizationId } });

    const trail = await auditTrail('account.email_changed');
    expect(JSON.parse(trail!.metadata!)).toMatchObject({ from: 'sarah@estate.test', to: 'sarah.new@estate.test' });
  });
});

describe('approval and organisation isolation', () => {
  it('keeps a member out until their organisation admin approves them', async () => {
    const estate = await estateWithHouses();
    const joined = await registerResident(estate.place);
    const membershipId: number = joined.body.registration.id;

    const pendingLogin = await login('ola@resident.test');
    expect(pendingLogin.status).toBe(200);
    expect(pendingLogin.body.activeMembership).toBeNull();
    expect(pendingLogin.body.memberships[0]).toMatchObject({ status: 'pending', canEnter: false });

    const tooEarly = await request(app)
      .post('/api/auth/select-membership')
      .set(bearer(pendingLogin.body.accessToken))
      .send({ membershipId });
    expect(tooEarly.status).toBe(403);
    expect(tooEarly.body.error.code).toBe('MEMBERSHIP_NOT_ACTIVE');

    const queue = await request(app).get('/api/memberships/organization').set(bearer(estate.adminToken));
    expect(queue.status).toBe(200);
    expect(queue.body.memberships).toHaveLength(1);
    expect(queue.body.memberships[0]).toMatchObject({
      id: membershipId,
      role: 'resident',
      house: { number: 'House 24', street: { name: 'Block B' } },
      user: { fullName: 'Ola Oladimeji', email: 'ola@resident.test' },
    });

    await request(app)
      .patch(`/api/memberships/organization/${membershipId}`)
      .set(bearer(estate.adminToken))
      .send({ status: 'active' });

    const approvedLogin = await login('ola@resident.test');
    expect(approvedLogin.body.activeMembership).toMatchObject({ role: 'resident', canEnter: true });
  });

  it('stops an admin of one organisation touching another organisation\'s members', async () => {
    const mine = await estateWithHouses('sarah@estate.test', 'Emerald Court Estate');
    const other = await activeEstate('david@estate.test', 'Palm Grove Estate');
    const joined = await registerResident(mine.place);
    const membershipId: number = joined.body.registration.id;

    const outsider = await request(app)
      .patch(`/api/memberships/organization/${membershipId}`)
      .set(bearer(other.adminToken))
      .send({ status: 'active' });
    expect(outsider.status).toBe(404);

    const otherQueue = await request(app).get('/api/memberships/organization').set(bearer(other.adminToken));
    expect(otherQueue.body.memberships).toEqual([]);

    const untouched = await prisma.membership.findUniqueOrThrow({ where: { id: membershipId } });
    expect(untouched.status).toBe('pending');
  });

  it('cuts off access immediately when an organisation is suspended', async () => {
    const { organizationId, adminToken } = await activeEstate();
    expect((await request(app).get('/api/memberships/organization').set(bearer(adminToken))).status).toBe(200);

    await request(app)
      .patch(`/api/admin/organizations/${organizationId}/status`)
      .set(bearer(await superAdminToken()))
      .send({ status: 'suspended' });

    // The access token has not expired, but its session was ended with the suspension.
    const after = await request(app).get('/api/memberships/organization').set(bearer(adminToken));
    expect(after.status).toBe(401);
    expect(after.body.error.code).toBe('INVALID_ACCESS_TOKEN');

    // A suspended estate also disappears from the public list.
    expect((await request(app).get('/api/estates')).body.estates).toEqual([]);
  });

  it('reserves platform routes for the super admin', async () => {
    const { adminToken } = await activeEstate();
    const asEstateAdmin = await request(app).get('/api/admin/organizations').set(bearer(adminToken));
    expect(asEstateAdmin.status).toBe(403);

    const asSuperAdmin = await request(app).get('/api/admin/organizations').set(bearer(await superAdminToken()));
    expect(asSuperAdmin.status).toBe(200);
    expect(asSuperAdmin.body.organizations[0]).toMatchObject({ name: 'Emerald Court Estate', memberCount: 1 });
  });
});

describe('tokens', () => {
  it('rejects missing, tampered, wrongly signed and unsigned access tokens', async () => {
    const { adminToken } = await activeEstate();
    const me = (token?: string) => {
      const req = request(app).get('/api/auth/me');
      return token ? req.set(bearer(token)) : req;
    };

    expect((await me(adminToken)).status).toBe(200);
    expect((await me()).status).toBe(401);
    expect((await me(adminToken.slice(0, -3) + 'abc')).status).toBe(401);

    const claims = jwt.decode(adminToken) as Record<string, unknown>;
    const forged = jwt.sign({ ...claims, sa: true }, 'an attacker chosen secret that is long enough');
    expect((await me(forged)).status).toBe(401);

    const unsigned = jwt.sign({ ...claims, sa: true }, '', { algorithm: 'none' });
    expect((await me(unsigned)).status).toBe(401);
  });

  it('rotates refresh tokens and revokes the whole session when a used one returns', async () => {
    await activeEstate();
    const session = await login('sarah@estate.test');
    const firstRefresh: string = session.body.refreshToken;

    const stored = await prisma.refreshToken.findMany();
    expect(stored.every((row) => /^[0-9a-f]{64}$/.test(row.tokenHash))).toBe(true);
    expect(stored.some((row) => row.tokenHash === firstRefresh)).toBe(false);

    const rotated = await post('/api/auth/refresh', { refreshToken: firstRefresh });
    expect(rotated.status).toBe(200);
    expect(rotated.body.refreshToken).not.toBe(firstRefresh);
    expect(rotated.body.activeMembership).toMatchObject({ role: 'estate_admin' });

    // The first token was already used: treated as stolen.
    const replay = await post('/api/auth/refresh', { refreshToken: firstRefresh });
    expect(replay.status).toBe(401);

    // ...which also kills the token the legitimate client was holding.
    const afterTheft = await post('/api/auth/refresh', { refreshToken: rotated.body.refreshToken });
    expect(afterTheft.status).toBe(401);
  });

  it('ends the session on logout', async () => {
    await activeEstate();
    const session = await login('sarah@estate.test');

    const out = await post('/api/auth/logout', { refreshToken: session.body.refreshToken });
    expect(out.status).toBe(204);

    const refresh = await post('/api/auth/refresh', { refreshToken: session.body.refreshToken });
    expect(refresh.status).toBe(401);
  });
});
