import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { hashPassword } from '../src/modules/auth/password.js';
import { resetDatabase } from './helpers.js';

const app = createApp();
const PASSWORD = 'correct horse battery';
const HOUR = 60 * 60 * 1000;

let passwordHash: string;

interface Estate {
  organizationId: number;
  streetId: number;
  house24: number;
  house25: number;
  admin: string;
  resident: string;
  residentMembershipId: number;
  security: string;
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const get = (path: string, token: string) => request(app).get(path).set(bearer(token));
const post = (path: string, token: string, body: object = {}) => request(app).post(path).set(bearer(token)).send(body);

async function signIn(email: string, password = PASSWORD): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ identifier: email, password });
  expect(res.status).toBe(200);
  expect(res.body.activeMembership).not.toBeNull();
  return res.body.accessToken;
}

/** An active estate with an admin, one resident in House 24, one security officer, all approved. */
async function seedEstate(tag: string, name: string): Promise<Estate> {
  const person = (fullName: string, role: string) =>
    prisma.user.create({ data: { fullName, email: `${role}@${tag}.test`, passwordHash } });

  const adminUser = await person(`Admin ${tag}`, 'admin');
  const organization = await prisma.organization.create({
    data: { type: 'estate', name, address: '1 Road', city: 'Lagos', totalHouses: 50, status: 'active', createdById: adminUser.id },
  });
  const organizationId = organization.id;
  const street = await prisma.street.create({ data: { organizationId, name: 'Block B' } });
  const house24 = await prisma.house.create({ data: { organizationId, streetId: street.id, number: 'House 24' } });
  const house25 = await prisma.house.create({ data: { organizationId, streetId: street.id, number: 'House 25' } });

  const residentUser = await person(`Resident ${tag}`, 'resident');
  const securityUser = await person(`Officer ${tag}`, 'security');
  await prisma.membership.create({ data: { userId: adminUser.id, organizationId, role: 'estate_admin', status: 'active' } });
  const residentMembership = await prisma.membership.create({
    data: { userId: residentUser.id, organizationId, role: 'resident', status: 'active', houseId: house24.id },
  });
  await prisma.membership.create({
    data: { userId: securityUser.id, organizationId, role: 'estate_security', status: 'active' },
  });

  return {
    organizationId,
    streetId: street.id,
    house24: house24.id,
    house25: house25.id,
    admin: await signIn(`admin@${tag}.test`),
    resident: await signIn(`resident@${tag}.test`),
    residentMembershipId: residentMembership.id,
    security: await signIn(`security@${tag}.test`),
  };
}

/** A window that is open right now. */
const openWindow = () => ({
  validFrom: new Date(Date.now() - HOUR).toISOString(),
  validTo: new Date(Date.now() + 3 * HOUR).toISOString(),
});

async function issue(token: string, body: object = {}) {
  const res = await post('/api/estate/passes', token, { visitorName: 'John Visitor', ...openWindow(), ...body });
  expect(res.status).toBe(201);
  return res.body.pass as { id: number; code: string; status: string };
}

let estate: Estate;

beforeEach(async () => {
  passwordHash ??= await hashPassword(PASSWORD);
  await resetDatabase();
  estate = await seedEstate('emerald', 'Emerald Court Estate');
});

afterAll(() => prisma.$disconnect());

describe('visitor codes', () => {
  it('lets a resident create a code for their own house, with phone optional', async () => {
    const window = openWindow();
    const res = await post('/api/estate/passes', estate.resident, {
      visitorName: '  Alice Smith ',
      purpose: 'delivery',
      ...window,
    });

    expect(res.status).toBe(201);
    expect(res.body.pass).toMatchObject({
      visitorName: 'Alice Smith',
      phone: null,
      purpose: 'delivery',
      status: 'active',
      house: { id: estate.house24, number: 'House 24', street: { name: 'Block B' } },
      host: { fullName: 'Resident emerald' },
      createdBy: { fullName: 'Resident emerald', role: 'resident', roleLabel: 'Resident' },
      admittedBy: null,
    });
    expect(res.body.pass.code).toMatch(/^[1-9][0-9]{6}$/);
    // The QR carries the code plus a signature; the short code alone is for typing.
    expect(res.body.pass.qrData).toMatch(new RegExp(`^PP1\\.v\\.${estate.organizationId}\\.${res.body.pass.code}\\.[\\w-]{22}$`));
    expect(new Date(res.body.pass.validFrom).toISOString()).toBe(window.validFrom);
    expect(new Date(res.body.pass.validTo).toISOString()).toBe(window.validTo);

    const withPhone = await issue(estate.resident, { phone: '0803 111 2222' });
    expect((await get(`/api/estate/passes/${withPhone.id}`, estate.resident)).body.pass.phone).toBe('08031112222');
  });

  it('refuses bad time windows and bad input', async () => {
    const send = (body: object) => post('/api/estate/passes', estate.resident, { visitorName: 'Bob', ...openWindow(), ...body });
    const at = (ms: number) => new Date(Date.now() + ms).toISOString();

    const backwards = await send({ validFrom: at(2 * HOUR), validTo: at(HOUR) });
    expect(backwards.status).toBe(400);
    expect(backwards.body.error.code).toBe('INVALID_TIME_WINDOW');
    expect(backwards.body.error.message).toBe('The end time must be later than the start time.');

    expect((await send({ validFrom: at(-5 * HOUR), validTo: at(-HOUR) })).body.error.message).toBe(
      'This time window has already passed.',
    );
    expect((await send({ validFrom: at(40 * 24 * HOUR), validTo: at(41 * 24 * HOUR) })).body.error.code).toBe('INVALID_TIME_WINDOW');
    expect((await send({ validFrom: at(0), validTo: at(9 * 24 * HOUR) })).body.error.code).toBe('INVALID_TIME_WINDOW');

    expect((await send({ validTo: 'tomorrow at 3' })).body.error.code).toBe('VALIDATION_ERROR');
    expect((await send({ visitorName: '' })).body.error.details.fields.visitorName).toBe('Visitor name is required.');
    expect((await send({ purpose: 'party' })).body.error.code).toBe('VALIDATION_ERROR');
    expect((await send({ phone: 'abc' })).body.error.details.fields.phone).toBe('Enter a valid phone number.');
    // A resident cannot aim a code at someone else's house, or set its status or code.
    expect((await send({ houseId: estate.house25 })).body.error.code).toBe('VALIDATION_ERROR');
    expect((await send({ status: 'checked_in' })).body.error.code).toBe('VALIDATION_ERROR');
    expect((await send({ code: 'AAAAAA' })).body.error.code).toBe('VALIDATION_ERROR');

    expect(await prisma.visitorPass.count()).toBe(0);
  });

  it('lets the estate admin issue a code for any house in the estate, but no other estate', async () => {
    const other = await seedEstate('palm', 'Palm Grove Estate');

    const missing = await post('/api/estate/passes', estate.admin, { visitorName: 'Contractor', ...openWindow() });
    expect(missing.body.error.details.fields.houseId).toBe('Select the house being visited.');

    const foreign = await post('/api/estate/passes', estate.admin, {
      visitorName: 'Contractor',
      ...openWindow(),
      houseId: other.house24,
    });
    expect(foreign.status).toBe(400);
    expect(foreign.body.error.code).toBe('HOUSE_NOT_IN_ESTATE');

    const issued = await post('/api/estate/passes', estate.admin, {
      visitorName: 'Contractor',
      purpose: 'maintenance',
      ...openWindow(),
      houseId: estate.house25,
    });
    expect(issued.status).toBe(201);
    expect(issued.body.pass).toMatchObject({
      house: { number: 'House 25' },
      host: null,
      createdBy: { fullName: 'Admin emerald', role: 'estate_admin', roleLabel: 'Estate Admin' },
    });

    // Security cannot issue codes.
    expect((await post('/api/estate/passes', estate.security, { visitorName: 'X', ...openWindow() })).status).toBe(403);
  });

  it('shows each role only the codes it should see', async () => {
    const other = await seedEstate('palm', 'Palm Grove Estate');
    const mine = await issue(estate.resident, { visitorName: 'My Guest' });
    const adminForMyHouse = await issue(estate.admin, { visitorName: 'Plumber', houseId: estate.house24 });
    const adminForNeighbour = await issue(estate.admin, { visitorName: 'Neighbour Guest', houseId: estate.house25 });
    const foreign = await issue(other.resident, { visitorName: 'Other Estate Guest' });

    const names = async (token: string, query = '') =>
      (await get(`/api/estate/passes${query}`, token)).body.passes.map((p: { visitorName: string }) => p.visitorName).sort();

    // Resident: their own codes plus admin-issued ones for their house.
    expect(await names(estate.resident)).toEqual(['My Guest', 'Plumber']);
    // Admin and security: the whole estate, and nothing from another estate.
    expect(await names(estate.admin)).toEqual(['My Guest', 'Neighbour Guest', 'Plumber']);
    expect(await names(estate.security)).toEqual(['My Guest', 'Neighbour Guest', 'Plumber']);
    expect(await names(other.admin)).toEqual(['Other Estate Guest']);

    expect(await names(estate.admin, '?search=plum')).toEqual(['Plumber']);
    expect(await names(estate.admin, `?search=${mine.code.toLowerCase()}`)).toEqual(['My Guest']);

    // By id: the same boundaries.
    expect((await get(`/api/estate/passes/${adminForMyHouse.id}`, estate.resident)).status).toBe(200);
    expect((await get(`/api/estate/passes/${adminForNeighbour.id}`, estate.resident)).status).toBe(404);
    expect((await get(`/api/estate/passes/${foreign.id}`, estate.admin)).status).toBe(404);
    expect((await get(`/api/estate/passes/${foreign.id}`, estate.security)).status).toBe(404);
    expect((await get('/api/estate/passes', '')).status).toBe(401);
  });

  it('revokes only unused codes, and only by their owner or the admin', async () => {
    const other = await seedEstate('palm', 'Palm Grove Estate');
    const mine = await issue(estate.resident);
    const adminIssued = await issue(estate.admin, { houseId: estate.house24 });

    // Not mine to revoke: the admin's code for my house, or anything from outside.
    expect((await post(`/api/estate/passes/${adminIssued.id}/revoke`, estate.resident)).status).toBe(404);
    expect((await post(`/api/estate/passes/${mine.id}/revoke`, other.admin)).status).toBe(404);
    expect((await post(`/api/estate/passes/${mine.id}/revoke`, other.resident)).status).toBe(404);
    expect((await post(`/api/estate/passes/${mine.id}/revoke`, estate.security)).status).toBe(403);

    const revoked = await post(`/api/estate/passes/${mine.id}/revoke`, estate.resident);
    expect(revoked.status).toBe(200);
    expect(revoked.body.pass.status).toBe('revoked');

    const twice = await post(`/api/estate/passes/${mine.id}/revoke`, estate.resident);
    expect(twice.status).toBe(409);
    expect(twice.body.error.code).toBe('PASS_NOT_ACTIVE');

    // The admin may revoke any code in the estate.
    expect((await post(`/api/estate/passes/${adminIssued.id}/revoke`, estate.admin)).status).toBe(200);

    // A revoked code does not open the gate.
    const lookup = await post('/api/estate/gate/lookup', estate.security, { code: mine.code });
    expect(lookup.body).toMatchObject({ verdict: 'revoked', canAdmit: false });
  });
});

describe('the gate', () => {
  it('admits a valid code once, then checks the visitor out', async () => {
    const pass = await issue(estate.resident, { visitorName: 'Alice Smith' });

    // However it is typed: lower case, with spaces or a dash.
    const typed = `${pass.code.slice(0, 3).toLowerCase()} - ${pass.code.slice(3)}`;
    const lookup = await post('/api/estate/gate/lookup', estate.security, { code: typed });
    expect(lookup.status).toBe(200);
    expect(lookup.body).toMatchObject({
      verdict: 'valid',
      canAdmit: true,
      pass: { id: pass.id, visitorName: 'Alice Smith', house: { number: 'House 24' }, host: { fullName: 'Resident emerald' } },
    });
    // Looking up does not admit anyone.
    expect((await get(`/api/estate/passes/${pass.id}`, estate.resident)).body.pass.status).toBe('active');

    const admitted = await post(`/api/estate/gate/passes/${pass.id}/admit`, estate.security);
    expect(admitted.status).toBe(200);
    expect(admitted.body.message).toBe('Alice Smith has been checked in.');
    expect(admitted.body.pass).toMatchObject({ status: 'checked_in', admittedBy: { fullName: 'Officer emerald' } });
    expect(admitted.body.pass.checkedInAt).not.toBeNull();

    // The same code cannot be used a second time.
    const again = await post(`/api/estate/gate/passes/${pass.id}/admit`, estate.security);
    expect(again.status).toBe(409);
    expect(again.body.error).toMatchObject({ code: 'PASS_NOT_VALID', details: { verdict: 'already_used' } });
    expect((await post('/api/estate/gate/lookup', estate.security, { code: pass.code })).body.verdict).toBe('already_used');

    const out = await post(`/api/estate/gate/passes/${pass.id}/checkout`, estate.security, { reason: 'Resident not answering' });
    expect(out.status).toBe(200);
    expect(out.body.pass.status).toBe('checked_out');
    expect(out.body.pass.checkedOutAt).not.toBeNull();

    const outAgain = await post(`/api/estate/gate/passes/${pass.id}/checkout`, estate.security, { reason: 'Resident not answering' });
    expect(outAgain.status).toBe(409);
    expect(outAgain.body.error.code).toBe('VISITOR_NOT_INSIDE');
  });

  it('refuses a code before its window opens and after it closes', async () => {
    const future = await issue(estate.resident, {
      validFrom: new Date(Date.now() + 2 * HOUR).toISOString(),
      validTo: new Date(Date.now() + 5 * HOUR).toISOString(),
    });
    const early = await post('/api/estate/gate/lookup', estate.security, { code: future.code });
    expect(early.body).toMatchObject({ verdict: 'not_yet_valid', canAdmit: false, message: 'This code is not valid yet.' });
    const forcedEarly = await post(`/api/estate/gate/passes/${future.id}/admit`, estate.security);
    expect(forcedEarly.status).toBe(409);
    expect(forcedEarly.body.error.details.verdict).toBe('not_yet_valid');

    // Move a pass into the past to stand in for time going by.
    const old = await issue(estate.resident);
    await prisma.visitorPass.update({
      where: { id: old.id },
      data: { validFrom: new Date(Date.now() - 5 * HOUR), validTo: new Date(Date.now() - HOUR) },
    });
    const late = await post('/api/estate/gate/lookup', estate.security, { code: old.code });
    expect(late.body).toMatchObject({ verdict: 'expired', canAdmit: false });
    expect(late.body.pass.status).toBe('expired');
    const forcedLate = await post(`/api/estate/gate/passes/${old.id}/admit`, estate.security);
    expect(forcedLate.status).toBe(409);
    expect(forcedLate.body.error.details.verdict).toBe('expired');

    // Neither was let in.
    expect(await prisma.visitorPass.count({ where: { status: 'checked_in' } })).toBe(0);
    // The resident sees it under "expired", not "active".
    const expired = await get('/api/estate/passes?status=expired', estate.resident);
    expect(expired.body.passes.map((p: { id: number }) => p.id)).toEqual([old.id]);
    const active = await get('/api/estate/passes?status=active', estate.resident);
    expect(active.body.passes.map((p: { id: number }) => p.id)).toEqual([future.id]);
  });

  it('lets only one of two simultaneous admissions through', async () => {
    const pass = await issue(estate.resident);
    const results = await Promise.all([
      post(`/api/estate/gate/passes/${pass.id}/admit`, estate.security),
      post(`/api/estate/gate/passes/${pass.id}/admit`, estate.security),
      post(`/api/estate/gate/passes/${pass.id}/admit`, estate.security),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect(await prisma.gateLog.count({ where: { passId: pass.id, action: 'entry', result: 'success' } })).toBe(1);
  });

  it('treats another estate\'s code as unknown, and keeps non-security staff off the gate', async () => {
    const other = await seedEstate('palm', 'Palm Grove Estate');
    const theirs = await issue(other.resident);
    const mine = await issue(estate.resident);

    const lookup = await post('/api/estate/gate/lookup', estate.security, { code: theirs.code });
    expect(lookup.body).toEqual({ kind: 'entry', verdict: 'invalid', canAdmit: false, canLetOut: false, message: 'This code was not found.', pass: null });
    expect((await post(`/api/estate/gate/passes/${theirs.id}/admit`, estate.security)).status).toBe(404);
    expect((await post(`/api/estate/gate/passes/${theirs.id}/checkout`, estate.security, { reason: 'Resident not answering' })).status).toBe(404);
    expect((await post(`/api/estate/gate/passes/${theirs.id}/deny`, estate.security)).status).toBe(404);
    expect((await get(`/api/estate/passes/${theirs.id}`, other.resident)).body.pass.status).toBe('active');

    // Residents and admins cannot admit visitors, not even their own.
    expect((await post('/api/estate/gate/lookup', estate.resident, { code: mine.code })).status).toBe(403);
    expect((await post(`/api/estate/gate/passes/${mine.id}/admit`, estate.resident)).status).toBe(403);
    expect((await post(`/api/estate/gate/passes/${mine.id}/admit`, estate.admin)).status).toBe(403);
    expect((await request(app).post('/api/estate/gate/lookup').send({ code: mine.code })).status).toBe(401);

    expect((await post('/api/estate/gate/lookup', estate.security, { code: 'ZZZZZZ' })).body.verdict).toBe('invalid');
    expect((await post('/api/estate/gate/lookup', estate.security, {})).status).toBe(400);
  });

  it('lets the officer refuse entry without using up the code', async () => {
    const pass = await issue(estate.resident, { visitorName: 'Suspicious Sam' });
    const denied = await post(`/api/estate/gate/passes/${pass.id}/deny`, estate.security, { reason: 'ID did not match' });
    expect(denied.status).toBe(200);
    expect(denied.body.message).toBe('Entry refused for Suspicious Sam.');
    expect(denied.body.pass.status).toBe('active');

    const logs = await get('/api/estate/logs?result=denied', estate.admin);
    expect(logs.body.logs[0]).toMatchObject({ result: 'denied', reason: 'officer: ID did not match', visitorName: 'Suspicious Sam' });
  });
});

describe('gate log', () => {
  it('records every entry, exit and refusal with who issued the code and which officer handled it', async () => {
    const guest = await issue(estate.resident, { visitorName: 'Alice Smith' });
    const contractor = await issue(estate.admin, { visitorName: 'Plumber Pete', houseId: estate.house25 });

    await post(`/api/estate/gate/passes/${guest.id}/admit`, estate.security);
    await post(`/api/estate/gate/passes/${contractor.id}/admit`, estate.security);
    await post(`/api/estate/gate/passes/${guest.id}/checkout`, estate.security, { reason: 'Resident not answering' });
    await post('/api/estate/gate/lookup', estate.security, { code: 'NOPE99' });
    await post('/api/estate/gate/lookup', estate.security, { code: guest.code }); // already used

    const all = await get('/api/estate/logs', estate.admin);
    expect(all.status).toBe(200);
    expect(all.body.total).toBe(5);
    // Newest first.
    expect(all.body.logs.map((l: { action: string; result: string; reason: string | null }) => [l.action, l.result, l.reason])).toEqual([
      ['entry', 'denied', 'already_used'],
      ['entry', 'denied', 'invalid'],
      ['exit', 'success', 'no exit code: Resident not answering'],
      ['entry', 'success', null],
      ['entry', 'success', null],
    ]);

    const entry = all.body.logs[4];
    expect(entry).toMatchObject({
      code: guest.code,
      visitorName: 'Alice Smith',
      house: { number: 'House 24', street: 'Block B' },
      host: 'Resident emerald',
      createdBy: { fullName: 'Resident emerald', role: 'resident', roleLabel: 'Resident' },
      officer: { fullName: 'Officer emerald' },
    });
    expect(all.body.logs[3]).toMatchObject({
      visitorName: 'Plumber Pete',
      createdBy: { fullName: 'Admin emerald', roleLabel: 'Estate Admin' },
      officer: { fullName: 'Officer emerald' },
    });
    // An unknown code is still recorded, with nothing attached to it.
    expect(all.body.logs[1]).toMatchObject({ code: 'NOPE99', visitorName: null, createdBy: null, officer: { fullName: 'Officer emerald' } });

    const count = async (query: string, token = estate.admin) => (await get(`/api/estate/logs${query}`, token)).body.total;
    expect(await count('?action=exit')).toBe(1);
    expect(await count('?result=denied')).toBe(2);
    expect(await count('?action=entry&result=success')).toBe(2);
    expect(await count('?search=plumber')).toBe(1);
    expect(await count('?search=Admin%20emerald')).toBe(1);
    expect(await count('?search=officer')).toBe(5);
    expect(await count('', estate.security)).toBe(5);

    // The resident sees only what happened on their own codes.
    const mine = await get('/api/estate/logs', estate.resident);
    expect(mine.body.logs.every((l: { visitorName: string }) => l.visitorName === 'Alice Smith')).toBe(true);
    expect(mine.body.total).toBe(3);

    // Another estate sees none of it.
    const other = await seedEstate('palm', 'Palm Grove Estate');
    expect(await count('', other.admin)).toBe(0);
    expect(await count('', other.security)).toBe(0);
  });
});

describe('dashboard numbers', () => {
  it('gives each role its own counters from real data', async () => {
    const inside = await issue(estate.resident, { visitorName: 'Inside Guest' });
    await issue(estate.resident, { visitorName: 'Expected Guest' });
    await issue(estate.admin, { visitorName: 'Neighbour Guest', houseId: estate.house25 });
    await post(`/api/estate/gate/passes/${inside.id}/admit`, estate.security);
    await post('/api/estate/gate/lookup', estate.security, { code: 'NOPE99' });

    const admin = await get('/api/estate/dashboard', estate.admin);
    expect(admin.body).toMatchObject({
      role: 'estate_admin',
      users: 2,
      residents: 1,
      security: 1,
      streets: 1,
      houses: 2,
      occupiedHouses: 1,
      entriesToday: 1,
      entriesTotal: 1,
      deniedToday: 1,
      insideNow: 1,
      activePasses: 2,
      pendingApprovals: 0,
      pendingChangeRequests: 0,
    });
    expect(admin.body.recentPasses).toHaveLength(3);

    const security = await get('/api/estate/dashboard', estate.security);
    expect(security.body).toEqual({ role: 'estate_security', expected: 2, insideNow: 1, admittedToday: 1, deniedToday: 1 });

    // The resident's numbers cover only their own codes.
    const resident = await get('/api/estate/dashboard', estate.resident);
    expect(resident.body).toMatchObject({ role: 'resident', activePasses: 1, insideNow: 1, totalPasses: 2 });
    expect(resident.body.recentPasses.map((p: { visitorName: string }) => p.visitorName).sort()).toEqual(['Expected Guest', 'Inside Guest']);

    const other = await seedEstate('palm', 'Palm Grove Estate');
    expect((await get('/api/estate/dashboard', other.admin)).body).toMatchObject({ entriesTotal: 0, activePasses: 0, insideNow: 0 });
  });
});

describe('estate admin: members and users', () => {
  it('creates a resident with a password who can sign in at once and is told to change it', async () => {
    const other = await seedEstate('palm', 'Palm Grove Estate');
    const body = {
      role: 'resident',
      fullName: 'Chief Adeleke Johnson',
      email: 'Chief@Example.test',
      phone: '+234 809 000 1111',
      password: 'starter passphrase 1',
      streetId: estate.streetId,
      houseId: estate.house25,
    };

    expect((await post('/api/estate-admin/users', estate.admin, { ...body, password: 'password123' })).body.error.code).toBe('WEAK_PASSWORD');
    expect((await post('/api/estate-admin/users', estate.admin, { ...body, houseId: other.house25 })).body.error.code).toBe('HOUSE_NOT_IN_ESTATE');
    expect((await post('/api/estate-admin/users', estate.admin, { ...body, email: 'resident@emerald.test' })).body.error.code).toBe('EMAIL_IN_USE');
    expect((await post('/api/estate-admin/users', estate.admin, { ...body, role: 'estate_admin' })).body.error.code).toBe('VALIDATION_ERROR');
    expect((await post('/api/estate-admin/users', estate.admin, { ...body, isSuperAdmin: true })).body.error.code).toBe('VALIDATION_ERROR');
    expect((await post('/api/estate-admin/users', estate.resident, body)).status).toBe(403);
    expect((await post('/api/estate-admin/users', estate.security, body)).status).toBe(403);
    expect(await prisma.user.count({ where: { email: 'chief@example.test' } })).toBe(0);

    const created = await post('/api/estate-admin/users', estate.admin, body);
    expect(created.status).toBe(201);
    expect(created.body.member).toMatchObject({
      role: 'resident',
      status: 'active',
      user: { fullName: 'Chief Adeleke Johnson', email: 'chief@example.test', phone: '+2348090001111' },
      house: { number: 'House 25', street: { name: 'Block B' } },
    });
    // The password never comes back, to the admin or anyone.
    expect(JSON.stringify(created.body)).not.toContain('starter passphrase');
    expect(JSON.stringify(created.body)).not.toContain('passwordHash');
    const stored = await prisma.user.findUniqueOrThrow({ where: { email: 'chief@example.test' } });
    expect(stored.passwordHash).toMatch(/^\$argon2id\$/);

    const session = await request(app).post('/api/auth/login').send({ identifier: 'chief@example.test', password: 'starter passphrase 1' });
    expect(session.status).toBe(200);
    expect(session.body.user.mustChangePassword).toBe(true);
    expect(session.body.activeMembership).toMatchObject({ role: 'resident', canEnter: true, house: { number: 'House 25' } });

    // Choosing their own password clears the flag.
    await post('/api/profile/change-password', session.body.accessToken, {
      currentPassword: 'starter passphrase 1',
      newPassword: 'my very own passphrase',
    });
    const profile = await get('/api/profile', session.body.accessToken);
    expect(profile.body.user.mustChangePassword).toBe(false);
  });

  it('creates a security officer with a gate and shift, and lets the admin move them', async () => {
    const other = await seedEstate('palm', 'Palm Grove Estate');
    const created = await post('/api/estate-admin/users', estate.admin, {
      role: 'estate_security',
      fullName: 'Officer Tunde Balogun',
      email: 'tunde@example.test',
      password: 'starter passphrase 2',
      assignedGate: 'Main Gate (Gate 1)',
      shift: 'Morning (06:00 - 14:00)',
    });
    expect(created.status).toBe(201);
    expect(created.body.member).toMatchObject({
      role: 'estate_security',
      status: 'active',
      assignedGate: 'Main Gate (Gate 1)',
      shift: 'Morning (06:00 - 14:00)',
      house: null,
    });
    const membershipId: number = created.body.member.id;

    // A resident's fields make no sense for security.
    const mixed = await post('/api/estate-admin/users', estate.admin, {
      role: 'estate_security',
      fullName: 'X Y',
      email: 'xy@example.test',
      password: 'starter passphrase 3',
      houseId: estate.house24,
    });
    expect(mixed.body.error.code).toBe('VALIDATION_ERROR');

    const moved = await request(app)
      .patch(`/api/estate-admin/security/${membershipId}`)
      .set(bearer(estate.admin))
      .send({ assignedGate: 'Service Gate (Gate 2)' });
    expect(moved.body.member).toMatchObject({ assignedGate: 'Service Gate (Gate 2)', shift: 'Morning (06:00 - 14:00)' });

    const outsider = await request(app)
      .patch(`/api/estate-admin/security/${membershipId}`)
      .set(bearer(other.admin))
      .send({ shift: 'Night' });
    expect(outsider.status).toBe(404);
    // The posting route is for security officers only.
    const notSecurity = await request(app)
      .patch(`/api/estate-admin/security/${estate.residentMembershipId}`)
      .set(bearer(estate.admin))
      .send({ shift: 'Night' });
    expect(notSecurity.status).toBe(404);

    // The new officer must choose their own password first; then the gate works.
    const officer = await signIn('tunde@example.test', 'starter passphrase 2');
    const pass = await issue(estate.resident);
    const tooEarly = await post(`/api/estate/gate/passes/${pass.id}/admit`, officer);
    expect(tooEarly.status).toBe(403);
    expect(tooEarly.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    expect((await get('/api/profile', officer)).status).toBe(200);
    const chosen = await post('/api/profile/change-password', officer, { currentPassword: 'starter passphrase 2', newPassword: 'my own gate passphrase' });
    expect(chosen.status).toBe(200);
    expect((await post(`/api/estate/gate/passes/${pass.id}/admit`, officer)).status).toBe(200);
  });

  it('lists residents and security with search and filters, for this estate only', async () => {
    await seedEstate('palm', 'Palm Grove Estate');
    await post('/api/estate-admin/users', estate.admin, {
      role: 'estate_security',
      fullName: 'Officer Tunde Balogun',
      email: 'tunde@example.test',
      password: 'starter passphrase 2',
    });

    const names = async (query = '') =>
      (await get(`/api/estate-admin/members${query}`, estate.admin)).body.members.map((m: { user: { fullName: string } }) => m.user.fullName).sort();

    expect(await names()).toEqual(['Officer Tunde Balogun', 'Officer emerald', 'Resident emerald']);
    expect(await names('?role=resident')).toEqual(['Resident emerald']);
    expect(await names('?role=estate_security')).toEqual(['Officer Tunde Balogun', 'Officer emerald']);
    expect(await names('?search=tunde')).toEqual(['Officer Tunde Balogun']);
    expect(await names('?search=House%2024')).toEqual(['Resident emerald']);
    expect(await names(`?streetId=${estate.streetId}`)).toEqual(['Resident emerald']);
    expect(await names('?status=pending')).toEqual([]);

    const res = await get('/api/estate-admin/members', estate.admin);
    expect(res.body.total).toBe(3);
    expect(JSON.stringify(res.body)).not.toContain('passwordHash');
    expect((await get('/api/estate-admin/members', estate.resident)).status).toBe(403);
  });
});

describe('notices', () => {
  it('lets the admin post notices that everyone in the estate, and nobody else, can read', async () => {
    const other = await seedEstate('palm', 'Palm Grove Estate');

    expect((await post('/api/estate-admin/notices', estate.resident, { title: 'Hi', message: 'Hello all' })).status).toBe(403);
    expect((await post('/api/estate-admin/notices', estate.admin, { title: '' })).status).toBe(400);

    const posted = await post('/api/estate-admin/notices', estate.admin, {
      title: 'Water shutdown',
      message: 'Water will be off on Saturday from 9am to 1pm.',
    });
    expect(posted.status).toBe(201);
    const noticeId: number = posted.body.notice.id;

    for (const token of [estate.admin, estate.resident, estate.security]) {
      const res = await get('/api/estate/notices', token);
      expect(res.status).toBe(200);
      expect(res.body.notices).toEqual([
        {
          id: noticeId,
          title: 'Water shutdown',
          message: 'Water will be off on Saturday from 9am to 1pm.',
          createdAt: expect.any(String),
          postedBy: 'Admin emerald',
        },
      ]);
    }
    expect((await get('/api/estate/notices', other.resident)).body.notices).toEqual([]);

    expect((await request(app).delete(`/api/estate-admin/notices/${noticeId}`).set(bearer(other.admin))).status).toBe(404);
    expect((await request(app).delete(`/api/estate-admin/notices/${noticeId}`).set(bearer(estate.admin))).status).toBe(204);
    expect((await get('/api/estate/notices', estate.resident)).body.total).toBe(0);
  });
});

describe('access rules', () => {
  it('keeps school and event accounts, and suspended members, out of estate routes', async () => {
    // A resident who is suspended loses access at once, even with a live token.
    await prisma.membership.update({ where: { id: estate.residentMembershipId }, data: { status: 'suspended' } });
    const suspended = await get('/api/estate/passes', estate.resident);
    expect(suspended.status).toBe(403);
    expect(suspended.body.error.code).toBe('ACCOUNT_NOT_ACTIVE');
    expect((await post('/api/estate/passes', estate.resident, { visitorName: 'X Y', ...openWindow() })).status).toBe(403);

    // A school admin has no business here.
    const user = await prisma.user.create({ data: { fullName: 'School Admin', email: 'admin@school.test', passwordHash } });
    const school = await prisma.organization.create({
      data: { type: 'school', name: 'Some School', schoolType: 'primary', status: 'active', createdById: user.id },
    });
    await prisma.membership.create({ data: { userId: user.id, organizationId: school.id, role: 'school_admin', status: 'active' } });
    const schoolAdmin = await signIn('admin@school.test');

    for (const path of ['/api/estate/passes', '/api/estate/logs', '/api/estate/dashboard', '/api/estate/notices', '/api/estate-admin/members']) {
      const res = await get(path, schoolAdmin);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('INSUFFICIENT_ROLE');
    }
  });

  it('will not remove a house that has visitor records', async () => {
    await issue(estate.admin, { houseId: estate.house25 });
    const res = await request(app).delete(`/api/estate-admin/houses/${estate.house25}`).set(bearer(estate.admin));
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('HOUSE_IN_USE');
    expect((await request(app).delete(`/api/estate-admin/streets/${estate.streetId}`).set(bearer(estate.admin))).status).toBe(409);
  });
});

describe('exit codes', () => {
  async function inside(visitorName = 'Alice Smith') {
    const pass = await issue(estate.resident, { visitorName });
    expect((await post(`/api/estate/gate/passes/${pass.id}/admit`, estate.security)).status).toBe(200);
    return pass;
  }

  async function exitCodeFor(passId: number, token = estate.resident) {
    const res = await post(`/api/estate/passes/${passId}/exit-code`, token);
    expect(res.status).toBe(200);
    return res.body.pass as { exitCode: string; exitQrData: string; exitCodeValidTo: string; status: string };
  }

  it('lets a visitor leave with the exit code the resident made, once', async () => {
    const pass = await inside();
    const made = await exitCodeFor(pass.id);
    expect(made.status).toBe('checked_in');
    expect(made.exitCode).toMatch(/^[1-9][0-9]{6}$/);
    expect(made.exitCode).not.toBe(pass.code);
    expect(made.exitQrData).toMatch(/^PP1\.x\./);
    const minutesLeft = (new Date(made.exitCodeValidTo).getTime() - Date.now()) / 60_000;
    expect(minutesLeft).toBeGreaterThan(115);
    expect(minutesLeft).toBeLessThanOrEqual(120);

    // The resident sees it again later; the officer never does.
    expect((await get(`/api/estate/passes/${pass.id}`, estate.resident)).body.pass.exitCode).toBe(made.exitCode);
    expect((await get(`/api/estate/passes/${pass.id}`, estate.security)).body.pass.exitCode).toBeNull();

    // The entry code no longer opens anything, and says what to do.
    const entryAgain = await post('/api/estate/gate/lookup', estate.security, { code: pass.code });
    expect(entryAgain.body).toMatchObject({
      kind: 'entry',
      verdict: 'already_used',
      canAdmit: false,
      canLetOut: false,
      message: 'This visitor is already inside. To leave, they need an exit code from the resident.',
    });

    const lookup = await post('/api/estate/gate/lookup', estate.security, { code: made.exitCode });
    expect(lookup.body).toMatchObject({
      kind: 'exit',
      verdict: 'valid',
      canAdmit: false,
      canLetOut: true,
      message: 'This exit code is valid. The visitor may leave.',
      pass: { id: pass.id, visitorName: 'Alice Smith', status: 'checked_in', exitCode: null },
    });

    const out = await post(`/api/estate/gate/passes/${pass.id}/let-out`, estate.security, { code: made.exitCode });
    expect(out.status).toBe(200);
    expect(out.body.message).toBe('Alice Smith has left the estate.');
    expect(out.body.pass.status).toBe('checked_out');
    expect(out.body.pass.checkedOutAt).not.toBeNull();

    // Used up.
    const again = await post(`/api/estate/gate/passes/${pass.id}/let-out`, estate.security, { code: made.exitCode });
    expect(again.status).toBe(409);
    expect(again.body.error).toMatchObject({ code: 'EXIT_CODE_NOT_VALID', details: { verdict: 'already_left' } });
    expect((await post('/api/estate/gate/lookup', estate.security, { code: made.exitCode })).body).toMatchObject({
      kind: 'exit',
      verdict: 'already_left',
      canLetOut: false,
    });

    const logs = (await get('/api/estate/logs?action=exit', estate.admin)).body.logs;
    expect(logs.map((log: { result: string; reason: string }) => [log.result, log.reason])).toEqual([
      ['denied', 'already_left'],
      ['denied', 'already_left'],
      ['success', 'exit code'],
    ]);

    const told = await prisma.notification.findFirst({ where: { type: 'visitor.left' } });
    expect(told?.body).toBe('Alice Smith left through the gate with the exit code you made.');
  });

  it('accepts the scanned exit QR as well as the typed code', async () => {
    const pass = await inside();
    const made = await exitCodeFor(pass.id);
    const lookup = await post('/api/estate/gate/lookup', estate.security, { code: made.exitQrData });
    expect(lookup.body).toMatchObject({ kind: 'exit', verdict: 'valid', canLetOut: true });
    const out = await post(`/api/estate/gate/passes/${pass.id}/let-out`, estate.security, { code: made.exitQrData });
    expect(out.status).toBe(200);

    // An entry QR is not an exit code.
    const other = await inside('Bola');
    await exitCodeFor(other.id);
    const entryQr = (await get(`/api/estate/passes/${other.id}`, estate.resident)).body.pass.qrData;
    const wrong = await post(`/api/estate/gate/passes/${other.id}/let-out`, estate.security, { code: entryQr });
    expect(wrong.status).toBe(409);
  });

  it('stops an exit code after two hours, and when the resident makes a new one', async () => {
    const pass = await inside();
    const first = await exitCodeFor(pass.id);
    const second = await exitCodeFor(pass.id);
    expect(second.exitCode).not.toBe(first.exitCode);

    // The replaced code is unknown at the gate and cannot let anyone out.
    expect((await post('/api/estate/gate/lookup', estate.security, { code: first.exitCode })).body.verdict).toBe('invalid');
    const old = await post(`/api/estate/gate/passes/${pass.id}/let-out`, estate.security, { code: first.exitCode });
    expect(old.status).toBe(409);
    expect(old.body.error.details.verdict).toBe('expired');

    await prisma.visitorPass.update({ where: { id: pass.id }, data: { exitCodeValidTo: new Date(Date.now() - 1000) } });
    const late = await post('/api/estate/gate/lookup', estate.security, { code: second.exitCode });
    expect(late.body).toMatchObject({
      kind: 'exit',
      verdict: 'expired',
      canLetOut: false,
      message: 'This exit code has expired. Ask the resident for a new one.',
    });
    const forced = await post(`/api/estate/gate/passes/${pass.id}/let-out`, estate.security, { code: second.exitCode });
    expect(forced.status).toBe(409);
    expect((await get(`/api/estate/passes/${pass.id}`, estate.resident)).body.pass.status).toBe('checked_in');
  });

  it('only makes exit codes for a visitor who is inside, for the people allowed to', async () => {
    const waiting = await issue(estate.resident);
    const notYet = await post(`/api/estate/passes/${waiting.id}/exit-code`, estate.resident);
    expect(notYet.status).toBe(409);
    expect(notYet.body.error.code).toBe('VISITOR_NOT_INSIDE');

    const pass = await inside();
    // The admin may make one for any visitor in the estate.
    expect((await exitCodeFor(pass.id, estate.admin)).exitCode).toMatch(/^[0-9]{7}$/);
    // The officer at the gate may not.
    expect((await post(`/api/estate/passes/${pass.id}/exit-code`, estate.security)).status).toBe(403);
    // Nor anyone in another estate.
    const other = await seedEstate('palm', 'Palm Grove Estate');
    expect((await post(`/api/estate/passes/${pass.id}/exit-code`, other.resident)).status).toBe(404);
    expect((await post(`/api/estate/gate/passes/${pass.id}/let-out`, other.security, { code: '1234567' })).status).toBe(404);
    // Residents cannot let visitors out themselves.
    expect((await post(`/api/estate/gate/passes/${pass.id}/let-out`, estate.resident, { code: '1234567' })).status).toBe(403);
  });

  it('lets the officer check a visitor out without an exit code only with a reason', async () => {
    const pass = await inside();
    const noReason = await post(`/api/estate/gate/passes/${pass.id}/checkout`, estate.security);
    expect(noReason.status).toBe(400);
    expect(noReason.body.error.details.fields.reason).toBe('Say why the visitor is leaving without an exit code.');

    const out = await post(`/api/estate/gate/passes/${pass.id}/checkout`, estate.security, { reason: 'Resident not answering' });
    expect(out.status).toBe(200);
    const log = (await get('/api/estate/logs?action=exit', estate.admin)).body.logs[0];
    expect(log).toMatchObject({ result: 'success', reason: 'no exit code: Resident not answering' });
    const told = await prisma.notification.findFirst({ where: { type: 'visitor.left' } });
    expect(told?.body).toBe('Alice Smith was checked out at the gate without an exit code. Reason: Resident not answering');
  });
});
