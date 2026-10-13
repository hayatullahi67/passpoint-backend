import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { resetDatabase } from './helpers.js';

const PASSWORD = 'correct horse battery staple';

const app = createApp();
// Lets a test pretend requests come from different addresses.
const proxied = createApp();
proxied.set('trust proxy', 1);

beforeEach(resetDatabase);
afterAll(() => prisma.$disconnect());

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const from = (address: string) => ({ 'X-Forwarded-For': address });

async function signUpEstateAdmin(email = 'sarah@estate.test', estateName = 'Emerald Court Estate') {
  const res = await request(app).post('/api/auth/register').send({
    fullName: 'Sarah Jenkins',
    email,
    password: PASSWORD,
    organizationType: 'estate',
    role: 'estate_admin',
    estateName,
    address: '1 Admiralty Way',
    city: 'Lagos',
    totalHouses: 120,
  });
  expect(res.status).toBe(201);
}

async function signIn(email = 'sarah@estate.test', password = PASSWORD) {
  const res = await request(app).post('/api/auth/login').send({ identifier: email, password });
  expect(res.status).toBe(200);
  return res.body as { accessToken: string; refreshToken: string };
}

const profile = (token: string) => request(app).get('/api/profile').set(bearer(token));
const loginFrom = (address: string, password: string, email = 'sarah@estate.test') =>
  request(proxied).post('/api/auth/login').set(from(address)).send({ identifier: email, password });

// ===========================================================================
describe('an access token stops working when its session ends', () => {
  beforeEach(() => signUpEstateAdmin());

  it('is refused straight after signing out', async () => {
    const session = await signIn();
    expect((await profile(session.accessToken)).status).toBe(200);

    expect((await request(app).post('/api/auth/logout').send({ refreshToken: session.refreshToken })).status).toBe(204);

    const after = await profile(session.accessToken);
    expect(after.status).toBe(401);
    expect(after.body.error.code).toBe('INVALID_ACCESS_TOKEN');
  });

  it('is refused on every device after "sign out everywhere"', async () => {
    const phone = await signIn();
    const laptop = await signIn();

    expect((await request(app).post('/api/auth/logout-all').set(bearer(phone.accessToken))).status).toBeLessThan(300);

    expect((await profile(phone.accessToken)).status).toBe(401);
    expect((await profile(laptop.accessToken)).status).toBe(401);
  });

  it('is refused on the other devices after a password change, but not on the one that changed it', async () => {
    const phone = await signIn();
    const laptop = await signIn();

    const changed = await request(app)
      .post('/api/profile/change-password')
      .set(bearer(phone.accessToken))
      .send({ currentPassword: PASSWORD, newPassword: 'a brand new passphrase' });
    expect(changed.status).toBe(200);

    expect((await profile(laptop.accessToken)).status).toBe(401);
    expect((await profile(phone.accessToken)).status).toBe(200);
  });

  it('keeps working after the refresh token is renewed', async () => {
    const session = await signIn();
    const renewed = await request(app).post('/api/auth/refresh').send({ refreshToken: session.refreshToken });
    expect(renewed.status).toBe(200);
    expect((await profile(renewed.body.accessToken)).status).toBe(200);
  });
});

// ===========================================================================
// LOGIN_MAX_FAILED_ATTEMPTS is 3 in the tests, so an address locks after 3
// failures and the account locks for everyone after 12.
describe('lockouts are counted per address', () => {
  beforeEach(() => signUpEstateAdmin());

  it('locks out the stranger who is guessing, not the owner of the account', async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      expect((await loginFrom('203.0.113.9', `wrong guess number ${attempt}`)).status).toBe(401);
    }
    // The stranger is locked, even with the right password.
    expect((await loginFrom('203.0.113.9', PASSWORD)).status).toBe(429);
    // The owner, on their own connection, signs in normally.
    expect((await loginFrom('198.51.100.20', PASSWORD)).status).toBe(200);
    // Which does not let the stranger back in.
    expect((await loginFrom('203.0.113.9', PASSWORD)).status).toBe(429);
  });

  it('still locks the account for everyone when guesses come from many addresses', async () => {
    for (let attempt = 0; attempt < 12; attempt++) {
      // Six addresses, two guesses each: no single address reaches its own limit.
      expect((await loginFrom(`203.0.113.${attempt % 6}`, `wrong guess number ${attempt}`)).status).toBe(401);
    }
    const owner = await loginFrom('198.51.100.20', PASSWORD);
    expect(owner.status).toBe(429);
    expect(owner.body.error.code).toBe('TOO_MANY_ATTEMPTS');
  });

  it('behaves the same for an email nobody has registered', async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      expect((await loginFrom('203.0.113.9', 'wrong guess here', 'nobody@nowhere.test')).status).toBe(401);
    }
    expect((await loginFrom('203.0.113.9', 'wrong guess here', 'nobody@nowhere.test')).status).toBe(429);
  });
});

// ===========================================================================
describe('search boxes', () => {
  it('treat % and _ as ordinary characters, not as "match anything"', async () => {
    await signUpEstateAdmin('sarah@estate.test', 'Emerald Court Estate');
    await signUpEstateAdmin('mary@estate.test', '100% Green_Estate');
    await prisma.organization.updateMany({ data: { status: 'active' } });

    const names = async (search: string) =>
      (await request(app).get('/api/estates').query({ search })).body.estates.map((estate: { name: string }) => estate.name);

    expect(await names('%')).toEqual(['100% Green_Estate']);
    expect(await names('_')).toEqual(['100% Green_Estate']);
    expect(await names('n_E')).toEqual(['100% Green_Estate']);
    expect(await names('E%t')).toEqual([]);
    expect((await names('estate')).sort()).toEqual(['100% Green_Estate', 'Emerald Court Estate']);
  });
});
