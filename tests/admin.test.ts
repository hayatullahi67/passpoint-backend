import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { hashPassword } from '../src/modules/auth/password.js';
import { auditTrail, resetDatabase } from './helpers.js';

const app = createApp();
const PASSWORD = 'correct horse battery';
const HOUR = 60 * 60 * 1000;

let passwordHash: string;
let root: string;
let ids: {
  rootId: number;
  estateId: number;
  schoolId: number;
  adminId: number;
  residentId: number;
  securityId: number;
  houseId: number;
};

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const get = (path: string, token = root) => request(app).get(path).set(bearer(token));
const post = (path: string, body: object, token = root) => request(app).post(path).set(bearer(token)).send(body);
const patch = (path: string, body: object, token = root) => request(app).patch(path).set(bearer(token)).send(body);
const login = (identifier: string, password = PASSWORD) =>
  request(app).post('/api/auth/login').send({ identifier, password });
/** Audit rows are written just after the response; give them a moment to land. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

async function tokenFor(email: string, password = PASSWORD): Promise<string> {
  const res = await login(email, password);
  expect(res.status).toBe(200);
  return res.body.accessToken;
}

beforeEach(async () => {
  passwordHash ??= await hashPassword(PASSWORD);
  await resetDatabase();

  const user = (fullName: string, email: string, extra: object = {}) =>
    prisma.user.create({ data: { fullName, email, passwordHash, ...extra } });

  const rootUser = await user('Root Admin', 'root@passpoint.test', { isSuperAdmin: true });
  const admin = await user('Sarah Jenkins', 'sarah@estate.test', { phone: '+2348031234567' });
  const resident = await user('Ola Oladimeji', 'ola@estate.test');
  const security = await user('Officer Mike', 'mike@estate.test');
  const schoolAdmin = await user('Stella Adams', 'stella@school.test');

  const estate = await prisma.organization.create({
    data: { type: 'estate', name: 'Emerald Court Estate', address: '1 Road', city: 'Lagos', totalHouses: 50, status: 'active', createdById: admin.id },
  });
  const school = await prisma.organization.create({
    data: { type: 'school', name: 'Excellent Glory School', schoolType: 'primary', address: 'Ikeja', status: 'pending', createdById: schoolAdmin.id },
  });
  const street = await prisma.street.create({ data: { organizationId: estate.id, name: 'Block B' } });
  const house = await prisma.house.create({ data: { organizationId: estate.id, streetId: street.id, number: 'House 24' } });

  const member = (userId: number, organizationId: number, role: 'estate_admin' | 'resident' | 'estate_security' | 'school_admin', extra: object = {}) =>
    prisma.membership.create({ data: { userId, organizationId, role, status: 'active', ...extra } });
  await member(admin.id, estate.id, 'estate_admin');
  await member(resident.id, estate.id, 'resident', { houseId: house.id });
  await member(security.id, estate.id, 'estate_security');
  await member(schoolAdmin.id, school.id, 'school_admin', { status: 'pending' });

  ids = {
    rootId: rootUser.id,
    estateId: estate.id,
    schoolId: school.id,
    adminId: admin.id,
    residentId: resident.id,
    securityId: security.id,
    houseId: house.id,
  };
  root = await tokenFor('root@passpoint.test');
});

afterAll(() => prisma.$disconnect());

describe('platform dashboard', () => {
  it('reports users, organisations by type and status, and what is waiting', async () => {
    const res = await get('/api/admin/dashboard');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      users: { total: 5, active: 5, suspended: 0 },
      organizations: {
        total: 2,
        pending: 1,
        estate: { total: 1, active: 1, pending: 0, suspended: 0, rejected: 0 },
        school: { total: 1, active: 0, pending: 1 },
        event: { total: 0, active: 0, pending: 0 },
      },
      pendingMemberships: 1,
      today: { gateEntries: 0 },
    });
    expect(res.body.awaitingActivation).toEqual([
      {
        id: ids.schoolId,
        type: 'school',
        name: 'Excellent Glory School',
        createdAt: expect.any(String),
        admin: { fullName: 'Stella Adams', email: 'stella@school.test' },
      },
    ]);

    await patch(`/api/admin/users/${ids.residentId}/status`, { status: 'suspended' });
    await patch(`/api/admin/organizations/${ids.schoolId}/status`, { status: 'active' });
    const after = await get('/api/admin/dashboard');
    expect(after.body.users).toEqual({ total: 5, active: 4, suspended: 1 });
    expect(after.body.organizations.school).toMatchObject({ active: 1, pending: 0 });
    expect(after.body.awaitingActivation).toEqual([]);
  });
});

describe('organisations', () => {
  it('lists with filters, search and paging', async () => {
    const names = async (query = '') =>
      (await get(`/api/admin/organizations${query}`)).body.organizations.map((o: { name: string }) => o.name).sort();

    expect(await names()).toEqual(['Emerald Court Estate', 'Excellent Glory School']);
    expect(await names('?status=pending')).toEqual(['Excellent Glory School']);
    expect(await names('?type=estate')).toEqual(['Emerald Court Estate']);
    expect(await names('?search=glory')).toEqual(['Excellent Glory School']);
    expect(await names('?type=event')).toEqual([]);

    const res = await get('/api/admin/organizations?type=estate');
    expect(res.body).toMatchObject({ page: 1, pageSize: 20, total: 1 });
    expect(res.body.organizations[0]).toMatchObject({
      name: 'Emerald Court Estate',
      memberCount: 3,
      admin: { fullName: 'Sarah Jenkins', email: 'sarah@estate.test' },
    });
    expect((await get('/api/admin/organizations?status=banana')).status).toBe(400);
  });

  it('shows one organisation with its members and a count per role', async () => {
    const res = await get(`/api/admin/organizations/${ids.estateId}`);
    expect(res.status).toBe(200);
    expect(res.body.organization).toMatchObject({ name: 'Emerald Court Estate', type: 'estate', totalHouses: 50, admin: { fullName: 'Sarah Jenkins' } });
    expect(res.body.roleBreakdown).toEqual({ estate_admin: 1, resident: 1, estate_security: 1 });
    expect(res.body.counts).toEqual({ members: 3, streets: 1, houses: 1, classes: 0, visitorCodes: 0 });
    expect(res.body.members.map((m: { roleLabel: string }) => m.roleLabel).sort()).toEqual(['Estate Admin', 'Estate Portal', 'Estate Resident']);
    expect(JSON.stringify(res.body)).not.toContain('passwordHash');

    expect((await get('/api/admin/organizations/999999')).status).toBe(404);
    expect((await get('/api/admin/organizations/abc')).status).toBe(400);
  });

  it('activates an organisation with a plan expiration date and rejects past dates', async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    const bad = await patch(`/api/admin/organizations/${ids.estateId}/status`, {
      status: 'active',
      expiresAt: past,
      durationValue: 1,
      durationUnit: 'days',
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_EXPIRATION');

    const future = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const ok = await patch(`/api/admin/organizations/${ids.estateId}/status`, {
      status: 'active',
      expiresAt: future,
      durationValue: 7,
      durationUnit: 'days',
    });
    expect(ok.status).toBe(200);
    const detail = await get(`/api/admin/organizations/${ids.estateId}`);
    expect(detail.body.organization.expiresAt).toBe(future);
  });
});

describe('users', () => {
  it('lists everyone with filters and search, never exposing password hashes', async () => {
    const names = async (query = '') =>
      (await get(`/api/admin/users${query}`)).body.users.map((u: { fullName: string }) => u.fullName).sort();

    expect(await names()).toEqual(['Officer Mike', 'Ola Oladimeji', 'Root Admin', 'Sarah Jenkins', 'Stella Adams']);
    expect(await names('?role=resident')).toEqual(['Ola Oladimeji']);
    expect(await names(`?organizationId=${ids.estateId}`)).toEqual(['Officer Mike', 'Ola Oladimeji', 'Sarah Jenkins']);
    expect(await names(`?organizationId=${ids.estateId}&role=estate_security`)).toEqual(['Officer Mike']);
    expect(await names('?search=stella')).toEqual(['Stella Adams']);
    expect(await names('?search=%2B2348031')).toEqual(['Sarah Jenkins']);
    expect(await names('?status=suspended')).toEqual([]);
    expect((await get('/api/admin/users?role=king')).status).toBe(400);

    const res = await get('/api/admin/users');
    expect(res.body.total).toBe(5);
    expect(JSON.stringify(res.body)).not.toContain('passwordHash');
    expect(JSON.stringify(res.body)).not.toContain('argon2');

    const one = await get(`/api/admin/users/${ids.residentId}`);
    expect(one.body.user).toMatchObject({
      fullName: 'Ola Oladimeji',
      email: 'ola@estate.test',
      status: 'active',
      isSuperAdmin: false,
      memberships: [{ role: 'resident', roleLabel: 'Estate Resident', status: 'active', organization: { name: 'Emerald Court Estate' } }],
    });
    expect((await get('/api/admin/users/999999')).status).toBe(404);
  });

  it('suspends a user everywhere at once, and reactivates them', async () => {
    const session = await login('ola@estate.test');
    const resident: string = session.body.accessToken;
    expect((await get('/api/estate/passes', resident)).status).toBe(200);

    const suspended = await patch(`/api/admin/users/${ids.residentId}/status`, { status: 'suspended' });
    expect(suspended.status).toBe(200);
    expect(suspended.body.user.status).toBe('suspended');

    // The token has not expired, but nothing works any more.
    expect((await get('/api/estate/passes', resident)).status).toBe(401);
    expect((await get('/api/profile', resident)).status).toBe(401);
    expect((await request(app).post('/api/auth/refresh').send({ refreshToken: session.body.refreshToken })).status).toBe(401);
    const blocked = await login('ola@estate.test');
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('ACCOUNT_SUSPENDED');

    const restored = await patch(`/api/admin/users/${ids.residentId}/status`, { status: 'active' });
    expect(restored.body.user.status).toBe('active');
    expect((await login('ola@estate.test')).status).toBe(200);

    expect((await patch(`/api/admin/users/${ids.residentId}/status`, { status: 'deleted' })).status).toBe(400);
    expect((await patch('/api/admin/users/999999/status', { status: 'suspended' })).status).toBe(404);
  });

  it('resets a password without ever revealing one', async () => {
    const before = await login('ola@estate.test');

    // Lock the account first, to show a reset also clears the lock.
    for (let attempt = 0; attempt < 3; attempt++) await login('ola@estate.test', 'wrong guess ' + attempt);
    expect((await login('ola@estate.test')).status).toBe(429);

    const weak = await post(`/api/admin/users/${ids.residentId}/reset-password`, { newPassword: 'password123' });
    expect(weak.status).toBe(400);
    expect(weak.body.error.code).toBe('WEAK_PASSWORD');

    const reset = await post(`/api/admin/users/${ids.residentId}/reset-password`, { newPassword: 'temporary passphrase 9' });
    expect(reset.status).toBe(200);
    expect(reset.body).toEqual({ message: 'Password reset for Ola Oladimeji. They must choose a new one when they sign in.' });
    expect(JSON.stringify(reset.body)).not.toContain('temporary passphrase');

    expect((await login('ola@estate.test', PASSWORD)).status).toBe(401);
    const after = await login('ola@estate.test', 'temporary passphrase 9');
    expect(after.status).toBe(200);
    expect(after.body.user.mustChangePassword).toBe(true);
    // Whoever was signed in before the reset is signed out.
    expect((await request(app).post('/api/auth/refresh').send({ refreshToken: before.body.refreshToken })).status).toBe(401);

    const stored = await prisma.user.findUniqueOrThrow({ where: { id: ids.residentId } });
    expect(stored.passwordHash).toMatch(/^\$argon2id\$/);
  });

  it('never lets super admin accounts be suspended or reset through the API', async () => {
    const other = await prisma.user.create({
      data: { fullName: 'Second Root', email: 'root2@passpoint.test', passwordHash, isSuperAdmin: true },
    });

    for (const userId of [ids.rootId, other.id]) {
      const suspend = await patch(`/api/admin/users/${userId}/status`, { status: 'suspended' });
      expect(suspend.status).toBe(403);
      expect(suspend.body.error.code).toBe('CANNOT_MANAGE_SUPER_ADMIN');
      const reset = await post(`/api/admin/users/${userId}/reset-password`, { newPassword: 'attacker chosen pass' });
      expect(reset.status).toBe(403);
    }
    expect((await login('root2@passpoint.test')).status).toBe(200);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: other.id } })).status).toBe('active');
  });
});

describe('audit log', () => {
  it('lists security events with filters and exports them as a safe CSV', async () => {
    await login('ola@estate.test', 'a wrong password');
    await login('ola@estate.test');
    await patch(`/api/admin/users/${ids.securityId}/status`, { status: 'suspended' });
    // A name that a spreadsheet would otherwise run as a formula.
    await prisma.user.update({ where: { id: ids.residentId }, data: { fullName: '=HYPERLINK("http://evil","x")' } });
    await settle();

    const actions = async (query = '') =>
      (await get(`/api/admin/audit-logs${query}`)).body.logs.map((l: { action: string }) => l.action);

    expect(await actions('?action=login.failed')).toEqual(['login.failed']);
    expect((await actions('?action=login.')).sort()).toEqual(['login.failed', 'login.success', 'login.success']);
    expect(await actions('?action=user.status_changed')).toEqual(['user.status_changed']);
    expect((await actions(`?userId=${ids.residentId}`)).sort()).toEqual(['login.failed', 'login.success']);
    expect(await actions('?search=status_changed')).toEqual(['user.status_changed']);
    expect(await actions(`?from=${new Date(Date.now() + HOUR).toISOString()}`)).toEqual([]);
    expect((await get('/api/admin/audit-logs?from=yesterday')).status).toBe(400);

    const changed = (await get('/api/admin/audit-logs?action=user.status_changed')).body.logs[0];
    expect(changed).toMatchObject({
      action: 'user.status_changed',
      user: { fullName: 'Root Admin', email: 'root@passpoint.test' },
      metadata: { targetUserId: ids.securityId, from: 'active', to: 'suspended' },
    });
    expect(changed.time).toEqual(expect.any(String));

    const csv = await get('/api/admin/audit-logs/export?action=login.');
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.headers['content-disposition']).toMatch(/^attachment; filename="hentory-audit-\d{4}-\d{2}-\d{2}\.csv"$/);
    const lines = csv.text.split('\r\n');
    expect(lines[0]).toBe('"id","time","action","user","email","ip","details"');
    expect(lines).toHaveLength(4);
    expect(csv.text).toContain(`"'=HYPERLINK(""http://evil"",""x"")"`);
    expect(csv.text).not.toMatch(/,"=/);

    // Taking an export is itself recorded.
    await settle();
    expect(await actions('?action=audit.exported')).toEqual(['audit.exported']);
  });
});

describe('gate activity across estates', () => {
  it('shows gate logs for the whole platform or one estate', async () => {
    const resident = await tokenFor('ola@estate.test');
    const security = await tokenFor('mike@estate.test');
    const created = await post(
      '/api/estate/passes',
      { visitorName: 'Alice Smith', validFrom: new Date(Date.now() - HOUR).toISOString(), validTo: new Date(Date.now() + HOUR).toISOString() },
      resident,
    );
    await post(`/api/estate/gate/passes/${created.body.pass.id}/admit`, {}, security);
    await post('/api/estate/gate/lookup', { code: 'NOPE99' }, security);

    const all = await get('/api/admin/gate-logs');
    expect(all.body.total).toBe(2);
    expect(all.body.logs[1]).toMatchObject({
      action: 'entry',
      result: 'success',
      visitorName: 'Alice Smith',
      organization: { id: ids.estateId, name: 'Emerald Court Estate' },
      officer: { fullName: 'Officer Mike' },
      createdBy: { fullName: 'Ola Oladimeji', role: 'resident' },
    });
    expect((await get('/api/admin/gate-logs?result=denied')).body.total).toBe(1);
    expect((await get(`/api/admin/gate-logs?organizationId=${ids.estateId}`)).body.total).toBe(2);
    expect((await get(`/api/admin/gate-logs?organizationId=${ids.schoolId}`)).body.total).toBe(0);

    expect((await get('/api/admin/dashboard')).body.today.gateEntries).toBe(1);
  });
});

describe('platform settings', () => {
  it('starts on the defaults, accepts changes in range, and applies them to new visitor codes', async () => {
    const initial = await get('/api/admin/settings');
    expect(initial.body.settings).toEqual({ passMaxWindowDays: 7, passMaxDaysAhead: 31 });
    expect(initial.body.rules.passMaxWindowDays).toEqual({ default: 7, min: 1, max: 30 });

    for (const body of [{ passMaxWindowDays: 0 }, { passMaxWindowDays: 31 }, { passMaxDaysAhead: 2.5 }, { passMaxWindowDays: '3' }, { unknown: 1 }, {}]) {
      expect((await patch('/api/admin/settings', body)).status).toBe(400);
    }
    expect((await get('/api/admin/settings')).body.settings).toEqual({ passMaxWindowDays: 7, passMaxDaysAhead: 31 });

    const resident = await tokenFor('ola@estate.test');
    const twoDayCode = () =>
      post(
        '/api/estate/passes',
        { visitorName: 'Weekend Guest', validFrom: new Date(Date.now() - HOUR).toISOString(), validTo: new Date(Date.now() + 48 * HOUR).toISOString() },
        resident,
      );
    expect((await twoDayCode()).status).toBe(201);

    const changed = await patch('/api/admin/settings', { passMaxWindowDays: 1 });
    expect(changed.status).toBe(200);
    expect(changed.body.settings).toEqual({ passMaxWindowDays: 1, passMaxDaysAhead: 31 });

    const refused = await twoDayCode();
    expect(refused.status).toBe(400);
    expect(refused.body.error.message).toBe('A code can be valid for at most 1 day(s).');

    await settle();
    const trail = await auditTrail('settings.changed');
    expect(JSON.parse(trail.metadata!)).toEqual({
      before: { passMaxWindowDays: 7, passMaxDaysAhead: 31 },
      after: { passMaxWindowDays: 1, passMaxDaysAhead: 31 },
    });
  });
});

describe('who may use the admin routes', () => {
  const routes: [string, string, object?][] = [
    ['get', '/api/admin/dashboard'],
    ['get', '/api/admin/organizations'],
    ['get', '/api/admin/users'],
    ['get', '/api/admin/audit-logs'],
    ['get', '/api/admin/audit-logs/export'],
    ['get', '/api/admin/gate-logs'],
    ['get', '/api/admin/settings'],
    ['patch', '/api/admin/settings', { passMaxWindowDays: 2 }],
  ];

  it('refuses everyone who is not a super admin', async () => {
    const estateAdmin = await tokenFor('sarah@estate.test');
    const resident = await tokenFor('ola@estate.test');

    const call = (method: string, path: string, body: object | undefined, token?: string) => {
      const req = method === 'get' ? request(app).get(path) : request(app).patch(path).send(body);
      return token ? req.set(bearer(token)) : req;
    };

    for (const [method, path, body] of routes) {
      expect((await call(method, path, body)).status, `${path} without a token`).toBe(401);
      for (const token of [estateAdmin, resident]) {
        const res = await call(method, path, body, token);
        expect(res.status, `${path} as a normal user`).toBe(403);
        expect(res.body.error.code).toBe('SUPER_ADMIN_ONLY');
      }
    }
    const targets = [
      patch(`/api/admin/users/${ids.residentId}/status`, { status: 'suspended' }, estateAdmin),
      post(`/api/admin/users/${ids.residentId}/reset-password`, { newPassword: 'attacker chosen pass' }, estateAdmin),
      patch(`/api/admin/organizations/${ids.schoolId}/status`, { status: 'active' }, estateAdmin),
      get(`/api/admin/users/${ids.residentId}`, estateAdmin),
      get(`/api/admin/organizations/${ids.estateId}`, estateAdmin),
    ];
    for (const res of await Promise.all(targets)) expect(res.status).toBe(403);

    expect((await prisma.user.findUniqueOrThrow({ where: { id: ids.residentId } })).status).toBe('active');
    expect((await get('/api/admin/settings')).body.settings.passMaxWindowDays).toBe(7);
  });

  it('stops a super admin whose rights were removed, even with a token that has not expired', async () => {
    expect((await get('/api/admin/users')).status).toBe(200);
    await prisma.user.update({ where: { id: ids.rootId }, data: { isSuperAdmin: false } });
    expect((await get('/api/admin/users')).status).toBe(403);
    expect((await patch(`/api/admin/users/${ids.residentId}/status`, { status: 'suspended' })).status).toBe(403);
  });
});
