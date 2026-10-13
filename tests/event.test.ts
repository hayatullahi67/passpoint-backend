import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { hashPassword } from '../src/modules/auth/password.js';
import { resetDatabase } from './helpers.js';

const app = createApp();
const PASSWORD = 'correct horse battery';
const DAY = 24 * 60 * 60 * 1000;

let passwordHash: string;

interface Organizer {
  organizationId: number;
  /** The event the security officer is assigned to. */
  weddingId: number;
  /** A second event of the same organiser. */
  summitId: number;
  organizer: string;
  security: string;
  securityMembershipId: number;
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

const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString();

/** An active organiser with two events and one security officer assigned to the first. */
async function seedOrganizer(tag: string, name: string): Promise<Organizer> {
  const organizerUser = await prisma.user.create({ data: { fullName: `Organizer ${tag}`, email: `organizer@${tag}.test`, passwordHash } });
  const securityUser = await prisma.user.create({ data: { fullName: `Officer ${tag}`, email: `security@${tag}.test`, passwordHash } });
  const organization = await prisma.organization.create({
    data: { type: 'event', name, description: 'Events company', status: 'active', createdById: organizerUser.id },
  });
  const organizationId = organization.id;
  await prisma.membership.create({ data: { userId: organizerUser.id, organizationId, role: 'event_organizer', status: 'active' } });
  const organizer = await signIn(`organizer@${tag}.test`);

  const create = async (title: string, type: string, capacity: number) => {
    const res = await post('/api/event/events', organizer, { title, type, startsAt: inDays(10), venue: 'Eko Hotels Grand Ballroom', capacity });
    expect(res.status).toBe(201);
    return res.body.event.id as number;
  };
  const weddingId = await create('Ola & Chioma Wedding', 'wedding', 10);
  const summitId = await create('Developers Summit', 'conference', 500);

  const membership = await prisma.membership.create({
    data: { userId: securityUser.id, organizationId, role: 'event_security', status: 'active', eventId: weddingId, assignedGate: 'Gate A' },
  });

  return {
    organizationId,
    weddingId,
    summitId,
    organizer,
    security: await signIn(`security@${tag}.test`),
    securityMembershipId: membership.id,
  };
}

interface Invite {
  id: number;
  code: string;
  status: string;
}

async function invite(o: Organizer, eventId: number, body: object = {}): Promise<Invite> {
  const res = await post(`/api/event/events/${eventId}/invitations`, o.organizer, { guestName: 'Dr. Adeleke Balogun', ...body });
  expect(res.status).toBe(201);
  return res.body.invitation;
}

let org: Organizer;

beforeEach(async () => {
  passwordHash ??= await hashPassword(PASSWORD);
  await resetDatabase();
  org = await seedOrganizer('royal', 'Royal Events Ltd');
});

afterAll(() => prisma.$disconnect());

describe('events', () => {
  it('lets an organiser create many events, each with its own date, venue and capacity', async () => {
    const startsAt = inDays(30);
    const res = await post('/api/event/events', org.organizer, {
      title: '  Corporate Gala Night ',
      type: 'corporate_gala',
      startsAt,
      venue: 'Lagos Civic Center',
      capacity: 250,
    });
    expect(res.status).toBe(201);
    expect(res.body.event).toMatchObject({
      title: 'Corporate Gala Night',
      type: 'corporate_gala',
      venue: 'Lagos Civic Center',
      capacity: 250,
      status: 'active',
      stats: { capacity: 250, invitations: 0, invitedPeople: 0, checkedInPeople: 0, spacesLeft: 250 },
    });
    expect(new Date(res.body.event.startsAt).toISOString()).toBe(startsAt);

    const list = await get('/api/event/events', org.organizer);
    expect(list.body.total).toBe(3);
    expect(list.body.events.map((e: { title: string }) => e.title).sort()).toEqual(['Corporate Gala Night', 'Developers Summit', 'Ola & Chioma Wedding']);
    expect((await get('/api/event/events?search=summit', org.organizer)).body.total).toBe(1);

    const send = (body: object) => post('/api/event/events', org.organizer, { title: 'X Event', startsAt, venue: 'Somewhere', capacity: 10, ...body });
    expect((await send({ startsAt: inDays(-1) })).body.error.code).toBe('EVENT_IN_THE_PAST');
    expect((await send({ startsAt: 'next friday' })).body.error.code).toBe('VALIDATION_ERROR');
    expect((await send({ capacity: 0 })).body.error.details.fields.capacity).toBe('Capacity must be at least 1.');
    expect((await send({ type: 'funeral' })).body.error.details.fields.type).toBe('Select the event type.');
    expect((await send({ title: '' })).body.error.details.fields.title).toBe('Event name is required.');
    expect((await send({ organizationId: 1 })).body.error.code).toBe('VALIDATION_ERROR');
    expect((await post('/api/event/events', org.security, { title: 'X Event', startsAt, venue: 'Y', capacity: 5 })).status).toBe(403);
    expect(await prisma.event.count()).toBe(3);
  });

  it('keeps each organiser to their own events, and security to their one event', async () => {
    const other = await seedOrganizer('prime', 'Prime Events');

    expect((await get(`/api/event/events/${org.weddingId}`, other.organizer)).status).toBe(404);
    expect((await patch(`/api/event/events/${org.weddingId}`, other.organizer, { title: 'Hijacked' })).status).toBe(404);
    expect((await get('/api/event/events', other.organizer)).body.events.every((e: { id: number }) => e.id !== org.weddingId)).toBe(true);

    // The officer sees only the wedding, not the organiser's other event.
    const mine = await get('/api/event/events', org.security);
    expect(mine.body.events.map((e: { id: number }) => e.id)).toEqual([org.weddingId]);
    expect((await get(`/api/event/events/${org.weddingId}`, org.security)).status).toBe(200);
    expect((await get(`/api/event/events/${org.summitId}`, org.security)).status).toBe(404);
    expect((await get(`/api/event/events/${org.summitId}/invitations`, org.security)).status).toBe(404);
    expect((await patch(`/api/event/events/${org.weddingId}`, org.security, { title: 'Mine now' })).status).toBe(403);
  });

  it('edits and cancels an event, and will not shrink it below the guests already invited', async () => {
    await invite(org, org.weddingId, { guestsAllowed: 3 });

    const edited = await patch(`/api/event/events/${org.weddingId}`, org.organizer, { venue: 'Landmark Centre', capacity: 6 });
    expect(edited.body.event).toMatchObject({ venue: 'Landmark Centre', capacity: 6, stats: { invitedPeople: 4, spacesLeft: 2 } });

    const tooSmall = await patch(`/api/event/events/${org.weddingId}`, org.organizer, { capacity: 3 });
    expect(tooSmall.status).toBe(409);
    expect(tooSmall.body.error.code).toBe('CAPACITY_BELOW_INVITED');
    expect((await patch(`/api/event/events/${org.weddingId}`, org.organizer, {})).status).toBe(400);
    expect((await patch(`/api/event/events/${org.weddingId}`, org.organizer, { status: 'deleted' })).status).toBe(400);

    const cancelled = await patch(`/api/event/events/${org.weddingId}`, org.organizer, { status: 'cancelled' });
    expect(cancelled.body.event.status).toBe('cancelled');
    const closed = await post(`/api/event/events/${org.weddingId}/invitations`, org.organizer, { guestName: 'Late Guest' });
    expect(closed.status).toBe(409);
    expect(closed.body.error.code).toBe('EVENT_NOT_ACTIVE');
  });
});

describe('invitations', () => {
  it('invites a guest with optional contact details, a table, a category and extra guests', async () => {
    const res = await post(`/api/event/events/${org.weddingId}/invitations`, org.organizer, {
      guestName: '  Chief Emeka Ofor ',
      phone: '0811 444 5555',
      email: 'Ofor@VIP-Holdings.com',
      guestsAllowed: 3,
      tableAssignment: 'VVIP Table 1',
      category: 'vvip',
      notes: 'Vegetarian',
    });
    expect(res.status).toBe(201);
    expect(res.body.invitation).toMatchObject({
      guestName: 'Chief Emeka Ofor',
      phone: '08114445555',
      email: 'ofor@vip-holdings.com',
      guestsAllowed: 3,
      tableAssignment: 'VVIP Table 1',
      category: 'vvip',
      notes: 'Vegetarian',
      status: 'invited',
      checkedInAt: null,
      event: { id: org.weddingId, title: 'Ola & Chioma Wedding' },
    });
    expect(res.body.invitation.code).toMatch(/^[A-HJ-KM-NP-Z2-9]{6}$/);

    const simple = await post(`/api/event/events/${org.weddingId}/invitations`, org.organizer, { guestName: 'Sarah Jenkins' });
    expect(simple.body.invitation).toMatchObject({ phone: null, email: null, guestsAllowed: 0, category: 'regular', tableAssignment: null });

    const send = (body: object) => post(`/api/event/events/${org.weddingId}/invitations`, org.organizer, { guestName: 'Someone', ...body });
    expect((await send({ guestName: '' })).body.error.details.fields.guestName).toBe('Guest name is required.');
    expect((await send({ guestsAllowed: -1 })).status).toBe(400);
    expect((await send({ guestsAllowed: 1.5 })).status).toBe(400);
    expect((await send({ category: 'royalty' })).body.error.details.fields.category).toBe('Select the guest category.');
    expect((await send({ email: 'not-an-email' })).status).toBe(400);
    expect((await send({ status: 'checked_in' })).body.error.code).toBe('VALIDATION_ERROR');
    expect((await send({ code: 'AAAAAA' })).body.error.code).toBe('VALIDATION_ERROR');
    expect((await post(`/api/event/events/${org.weddingId}/invitations`, org.security, { guestName: 'Gate Crasher' })).status).toBe(403);
  });

  it('will not invite more people than the venue holds', async () => {
    // Capacity is 10. Each invitation counts the guest plus the people they bring.
    await invite(org, org.weddingId, { guestName: 'Family One', guestsAllowed: 5 });
    await invite(org, org.weddingId, { guestName: 'Family Two', guestsAllowed: 2 });

    const tooMany = await post(`/api/event/events/${org.weddingId}/invitations`, org.organizer, { guestName: 'Big Group', guestsAllowed: 1 });
    expect(tooMany.status).toBe(409);
    expect(tooMany.body.error).toMatchObject({ code: 'EVENT_FULL', message: 'Only 1 space(s) left at this event; this invitation needs 2.' });

    const last = await invite(org, org.weddingId, { guestName: 'Last Seat' });
    expect((await get(`/api/event/events/${org.weddingId}`, org.organizer)).body.event.stats).toMatchObject({
      invitations: 3,
      invitedPeople: 10,
      spacesLeft: 0,
    });
    expect((await post(`/api/event/events/${org.weddingId}/invitations`, org.organizer, { guestName: 'One More' })).status).toBe(409);

    // Raising someone's extra guests is checked against the space too.
    expect((await patch(`/api/event/invitations/${last.id}`, org.organizer, { guestsAllowed: 1 })).body.error.code).toBe('EVENT_FULL');

    // Cancelling frees the seats.
    const cancelled = await post(`/api/event/invitations/${last.id}/cancel`, org.organizer);
    expect(cancelled.body.invitation.status).toBe('cancelled');
    expect((await post(`/api/event/events/${org.weddingId}/invitations`, org.organizer, { guestName: 'One More' })).status).toBe(201);
    expect((await post(`/api/event/invitations/${last.id}/cancel`, org.organizer)).status).toBe(409);
  });

  it('lists, searches, edits and isolates the guest list', async () => {
    const other = await seedOrganizer('prime', 'Prime Events');
    const vip = await invite(org, org.weddingId, { guestName: 'Dr. Adeleke Balogun', category: 'vip', tableAssignment: 'VIP Table 4', phone: '+2348031234567' });
    await invite(org, org.weddingId, { guestName: 'Sarah Jenkins' });
    await invite(org, org.summitId, { guestName: 'Summit Speaker' });
    const foreign = await invite(other, other.weddingId, { guestName: 'Other Organiser Guest' });

    const names = async (token: string, eventId: number, query = '') =>
      (await get(`/api/event/events/${eventId}/invitations${query}`, token)).body.invitations.map((i: { guestName: string }) => i.guestName).sort();

    expect(await names(org.organizer, org.weddingId)).toEqual(['Dr. Adeleke Balogun', 'Sarah Jenkins']);
    expect(await names(org.organizer, org.summitId)).toEqual(['Summit Speaker']);
    expect(await names(org.security, org.weddingId)).toEqual(['Dr. Adeleke Balogun', 'Sarah Jenkins']);
    expect(await names(org.organizer, org.weddingId, '?category=vip')).toEqual(['Dr. Adeleke Balogun']);
    expect(await names(org.organizer, org.weddingId, '?search=table%204')).toEqual(['Dr. Adeleke Balogun']);
    expect(await names(org.organizer, org.weddingId, `?search=${vip.code.toLowerCase()}`)).toEqual(['Dr. Adeleke Balogun']);
    expect(await names(org.organizer, org.weddingId, '?status=checked_in')).toEqual([]);

    const edited = await patch(`/api/event/invitations/${vip.id}`, org.organizer, { tableAssignment: 'VIP Table 1', phone: null, guestsAllowed: 1 });
    expect(edited.body.invitation).toMatchObject({ tableAssignment: 'VIP Table 1', phone: null, guestsAllowed: 1, category: 'vip' });
    expect((await patch(`/api/event/invitations/${vip.id}`, org.security, { guestName: 'Changed' })).status).toBe(403);
    expect((await patch(`/api/event/invitations/${vip.id}`, org.organizer, { status: 'checked_in' })).status).toBe(400);

    // Another organiser's guests are out of reach in every way.
    expect((await get(`/api/event/events/${other.weddingId}/invitations`, org.organizer)).status).toBe(404);
    expect((await get(`/api/event/invitations/${foreign.id}`, org.organizer)).status).toBe(404);
    expect((await patch(`/api/event/invitations/${foreign.id}`, org.organizer, { guestName: 'Mine' })).status).toBe(404);
    expect((await post(`/api/event/invitations/${foreign.id}/cancel`, org.organizer)).status).toBe(404);
    expect((await post(`/api/event/events/${other.weddingId}/invitations`, org.organizer, { guestName: 'Planted' })).status).toBe(404);
  });
});

describe('the door', () => {
  it('checks a guest in once, counting the people they bring', async () => {
    const guest = await invite(org, org.weddingId, { guestName: 'Dr. Adeleke Balogun', guestsAllowed: 1, tableAssignment: 'VIP Table 4' });

    const typed = `${guest.code.slice(0, 3).toLowerCase()}-${guest.code.slice(3)}`;
    const lookup = await post('/api/event/gate/lookup', org.security, { code: typed });
    expect(lookup.status).toBe(200);
    expect(lookup.body).toMatchObject({
      verdict: 'valid',
      canCheckIn: true,
      event: { id: org.weddingId, title: 'Ola & Chioma Wedding' },
      invitation: { id: guest.id, guestName: 'Dr. Adeleke Balogun', guestsAllowed: 1, tableAssignment: 'VIP Table 4', status: 'invited' },
    });

    const admitted = await post(`/api/event/gate/invitations/${guest.id}/check-in`, org.security);
    expect(admitted.status).toBe(200);
    expect(admitted.body.message).toBe('Dr. Adeleke Balogun (+1) has been checked in.');
    expect(admitted.body.invitation).toMatchObject({ status: 'checked_in', checkedInBy: { fullName: 'Officer royal' } });
    expect(admitted.body.invitation.checkedInAt).not.toBeNull();

    const again = await post(`/api/event/gate/invitations/${guest.id}/check-in`, org.security);
    expect(again.status).toBe(409);
    expect(again.body.error).toMatchObject({ code: 'INVITATION_NOT_VALID', details: { verdict: 'already_checked_in' } });
    expect((await post('/api/event/gate/lookup', org.security, { code: guest.code })).body).toMatchObject({ verdict: 'already_checked_in', canCheckIn: false });

    expect((await get(`/api/event/events/${org.weddingId}`, org.organizer)).body.event.stats).toMatchObject({
      checkedInInvitations: 1,
      checkedInPeople: 2,
      expectedInvitations: 0,
    });
  });

  it('lets only one of several simultaneous check-ins through', async () => {
    const guest = await invite(org, org.weddingId);
    const results = await Promise.all([1, 2, 3].map(() => post(`/api/event/gate/invitations/${guest.id}/check-in`, org.security)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect(await prisma.eventGateLog.count({ where: { invitationId: guest.id, action: 'check_in', result: 'success' } })).toBe(1);
  });

  it('refuses cancelled invitations, other events\' invitations and unknown codes', async () => {
    const other = await seedOrganizer('prime', 'Prime Events');
    const cancelled = await invite(org, org.weddingId, { guestName: 'Cancelled Guest' });
    await post(`/api/event/invitations/${cancelled.id}/cancel`, org.organizer);
    const summitGuest = await invite(org, org.summitId, { guestName: 'Summit Speaker' });
    const foreign = await invite(other, other.weddingId, { guestName: 'Foreign Guest' });

    expect((await post('/api/event/gate/lookup', org.security, { code: cancelled.code })).body.verdict).toBe('cancelled');
    expect((await post(`/api/event/gate/invitations/${cancelled.id}/check-in`, org.security)).body.error.details.verdict).toBe('cancelled');

    // A real invitation of the same organiser, but for the event next door.
    const wrong = await post('/api/event/gate/lookup', org.security, { code: summitGuest.code });
    expect(wrong.body).toMatchObject({ verdict: 'wrong_event', canCheckIn: false, message: 'This invitation is for a different event.' });
    const forced = await post(`/api/event/gate/invitations/${summitGuest.id}/check-in`, org.security);
    expect(forced.status).toBe(409);
    expect(forced.body.error.details.verdict).toBe('wrong_event');
    // Even naming the other event does not move a security officer off their own door.
    const named = await post('/api/event/gate/lookup', org.security, { code: summitGuest.code, eventId: org.summitId });
    expect(named.body.verdict).toBe('wrong_event');

    // Another organiser's code is simply unknown.
    const unknown = await post('/api/event/gate/lookup', org.security, { code: foreign.code });
    expect(unknown.body).toMatchObject({ verdict: 'invalid', canCheckIn: false, invitation: null });
    expect((await post(`/api/event/gate/invitations/${foreign.id}/check-in`, org.security)).status).toBe(404);
    expect((await post(`/api/event/gate/invitations/${foreign.id}/deny`, org.security)).status).toBe(404);
    expect((await post('/api/event/gate/lookup', org.security, { code: 'ZZZZZZ' })).body.verdict).toBe('invalid');
    expect((await post('/api/event/gate/lookup', org.security, {})).status).toBe(400);
    expect((await request(app).post('/api/event/gate/lookup').send({ code: summitGuest.code })).status).toBe(401);

    expect(await prisma.invitation.count({ where: { status: 'checked_in' } })).toBe(0);
  });

  it('stops check-ins once an event is cancelled', async () => {
    const guest = await invite(org, org.weddingId);
    await patch(`/api/event/events/${org.weddingId}`, org.organizer, { status: 'cancelled' });
    expect((await post('/api/event/gate/lookup', org.security, { code: guest.code })).body.verdict).toBe('event_not_active');
    expect((await post(`/api/event/gate/invitations/${guest.id}/check-in`, org.security)).status).toBe(409);
  });

  it('lets the organiser check guests in at any of their events, and undo a mistake', async () => {
    const summitGuest = await invite(org, org.summitId, { guestName: 'Summit Speaker' });

    // The organiser must say which event's door they are on.
    expect((await post('/api/event/gate/lookup', org.organizer, { code: summitGuest.code })).body.error.code).toBe('EVENT_REQUIRED');
    const lookup = await post('/api/event/gate/lookup', org.organizer, { code: summitGuest.code, eventId: org.summitId });
    expect(lookup.body).toMatchObject({ verdict: 'valid', canCheckIn: true });

    const admitted = await post(`/api/event/gate/invitations/${summitGuest.id}/check-in`, org.organizer);
    expect(admitted.body.invitation).toMatchObject({ status: 'checked_in', checkedInBy: { fullName: 'Organizer royal' } });

    // Security cannot undo; the organiser can.
    expect((await post(`/api/event/gate/invitations/${summitGuest.id}/undo`, org.security)).status).toBe(403);
    const undone = await post(`/api/event/gate/invitations/${summitGuest.id}/undo`, org.organizer);
    expect(undone.body.invitation).toMatchObject({ status: 'invited', checkedInAt: null, checkedInBy: null });
    expect((await post(`/api/event/gate/invitations/${summitGuest.id}/undo`, org.organizer)).status).toBe(409);

    // After the correction the guest can be checked in again.
    expect((await post(`/api/event/gate/invitations/${summitGuest.id}/check-in`, org.organizer)).status).toBe(200);
  });

  it('lets the officer refuse entry without using up the invitation', async () => {
    const guest = await invite(org, org.weddingId, { guestName: 'Suspicious Sam' });
    const denied = await post(`/api/event/gate/invitations/${guest.id}/deny`, org.security, { reason: 'Name did not match ID' });
    expect(denied.body.message).toBe('Entry refused for Suspicious Sam.');
    expect(denied.body.invitation.status).toBe('invited');
    expect((await post(`/api/event/gate/invitations/${guest.id}/check-in`, org.security)).status).toBe(200);
  });
});

describe('door log and dashboard', () => {
  it('records check-ins, refusals and corrections with who handled each', async () => {
    const other = await seedOrganizer('prime', 'Prime Events');
    const guest = await invite(org, org.weddingId, { guestName: 'Dr. Adeleke Balogun', guestsAllowed: 1, category: 'vip' });

    await post(`/api/event/gate/invitations/${guest.id}/check-in`, org.security);
    await post('/api/event/gate/lookup', org.security, { code: 'NOPE99' });
    await post(`/api/event/gate/invitations/${guest.id}/undo`, org.organizer);
    await post(`/api/event/gate/invitations/${guest.id}/deny`, org.security, { reason: 'No ID' });

    const all = await get(`/api/event/events/${org.weddingId}/logs`, org.organizer);
    expect(all.body.total).toBe(4);
    expect(all.body.logs.map((l: { action: string; result: string; reason: string | null }) => [l.action, l.result, l.reason])).toEqual([
      ['check_in', 'denied', 'officer: No ID'],
      ['undo', 'success', null],
      ['check_in', 'denied', 'invalid'],
      ['check_in', 'success', null],
    ]);
    expect(all.body.logs[3]).toMatchObject({
      code: guest.code,
      guest: { guestName: 'Dr. Adeleke Balogun', guestsAllowed: 1, category: 'vip' },
      officer: { fullName: 'Officer royal' },
    });
    expect(all.body.logs[1].officer.fullName).toBe('Organizer royal');
    expect(all.body.logs[2]).toMatchObject({ code: 'NOPE99', guest: null });

    const count = async (query: string, token = org.organizer) =>
      (await get(`/api/event/events/${org.weddingId}/logs${query}`, token)).body.total;
    expect(await count('?result=denied')).toBe(2);
    expect(await count('?search=adeleke')).toBe(3);
    expect(await count('', org.security)).toBe(4);
    expect((await get(`/api/event/events/${org.summitId}/logs`, org.organizer)).body.total).toBe(0);
    expect((await get(`/api/event/events/${org.summitId}/logs`, org.security)).status).toBe(404);
    expect((await get(`/api/event/events/${org.weddingId}/logs`, other.organizer)).status).toBe(404);
  });

  it('gives the organiser and the officer their own counters from real data', async () => {
    const a = await invite(org, org.weddingId, { guestName: 'Guest A', guestsAllowed: 2 });
    await invite(org, org.weddingId, { guestName: 'Guest B' });
    await invite(org, org.summitId, { guestName: 'Summit Speaker' });
    await post(`/api/event/gate/invitations/${a.id}/check-in`, org.security);

    const wedding = await get(`/api/event/dashboard?eventId=${org.weddingId}`, org.organizer);
    expect(wedding.body).toMatchObject({
      role: 'event_organizer',
      events: { total: 2, active: 2, upcoming: 2 },
      securityTeam: 1,
      pendingApprovals: 0,
      event: {
        id: org.weddingId,
        title: 'Ola & Chioma Wedding',
        securityAssigned: 1,
        stats: {
          capacity: 10,
          invitations: 2,
          invitedPeople: 4,
          checkedInInvitations: 1,
          checkedInPeople: 3,
          expectedInvitations: 1,
          expectedPeople: 1,
          spacesLeft: 6,
          cancelledInvitations: 0,
        },
      },
    });
    expect((await get(`/api/event/dashboard?eventId=${org.summitId}`, org.organizer)).body.event).toMatchObject({ securityAssigned: 0, stats: { invitations: 1 } });
    // With no event named, the next one coming up is in focus.
    expect((await get('/api/event/dashboard', org.organizer)).body.event).not.toBeNull();

    const officer = await get('/api/event/dashboard', org.security);
    expect(officer.body).toMatchObject({
      role: 'event_security',
      assignedGate: 'Gate A',
      myCheckIns: 1,
      event: { id: org.weddingId, stats: { checkedInPeople: 3, expectedInvitations: 1 } },
    });

    const other = await seedOrganizer('prime', 'Prime Events');
    expect((await get(`/api/event/dashboard?eventId=${org.weddingId}`, other.organizer)).status).toBe(404);
  });
});

describe('the organiser\'s security team', () => {
  it('lists the team with the event, gate and check-ins of each officer', async () => {
    const guest = await invite(org, org.weddingId);
    await post(`/api/event/gate/invitations/${guest.id}/check-in`, org.security);

    const team = await get('/api/event-organizer/members', org.organizer);
    expect(team.body.total).toBe(1);
    expect(team.body.members[0]).toMatchObject({
      id: org.securityMembershipId,
      role: 'event_security',
      status: 'active',
      assignedGate: 'Gate A',
      user: { fullName: 'Officer royal', email: 'security@royal.test' },
      event: { id: org.weddingId, title: 'Ola & Chioma Wedding' },
      checkIns: 1,
    });
    expect((await get(`/api/event-organizer/members?eventId=${org.summitId}`, org.organizer)).body.total).toBe(0);
    expect((await get('/api/event-organizer/members?search=officer', org.organizer)).body.total).toBe(1);
    expect((await get('/api/event-organizer/members', org.security)).status).toBe(403);
    expect(JSON.stringify(team.body)).not.toContain('passwordHash');
  });

  it('moves an officer to another event of the same organiser only', async () => {
    const other = await seedOrganizer('prime', 'Prime Events');
    const summitGuest = await invite(org, org.summitId, { guestName: 'Summit Speaker' });

    expect((await patch(`/api/event-organizer/security/${org.securityMembershipId}`, org.organizer, { eventId: other.weddingId })).body.error.code).toBe('EVENT_NOT_YOURS');
    expect((await patch(`/api/event-organizer/security/${org.securityMembershipId}`, other.organizer, { eventId: other.weddingId })).status).toBe(404);
    expect((await patch(`/api/event-organizer/security/${org.securityMembershipId}`, org.organizer, {})).status).toBe(400);

    const moved = await patch(`/api/event-organizer/security/${org.securityMembershipId}`, org.organizer, { eventId: org.summitId, assignedGate: 'Gate B' });
    expect(moved.status).toBe(200);
    expect(moved.body.member).toMatchObject({ assignedGate: 'Gate B', event: { id: org.summitId, title: 'Developers Summit' } });

    // The officer's door is now the summit: its guests get in, and the wedding is out of reach.
    expect((await post(`/api/event/gate/invitations/${summitGuest.id}/check-in`, org.security)).status).toBe(200);
    expect((await get(`/api/event/events/${org.weddingId}`, org.security)).status).toBe(404);
  });

  it('creates a security officer with a password for one of the organiser\'s events', async () => {
    const other = await seedOrganizer('prime', 'Prime Events');
    const body = { fullName: 'Officer Sam Okon', email: 'Sam@Example.test', password: 'starter passphrase 1', eventId: org.summitId, assignedGate: 'Main Entrance' };

    expect((await post('/api/event-organizer/users', org.organizer, { ...body, eventId: other.weddingId })).body.error.code).toBe('EVENT_NOT_YOURS');
    expect((await post('/api/event-organizer/users', org.organizer, { ...body, password: 'password123' })).body.error.code).toBe('WEAK_PASSWORD');
    expect((await post('/api/event-organizer/users', org.organizer, { ...body, email: 'security@royal.test' })).body.error.code).toBe('EMAIL_IN_USE');
    expect((await post('/api/event-organizer/users', org.organizer, { ...body, role: 'event_organizer' })).body.error.code).toBe('VALIDATION_ERROR');
    expect((await post('/api/event-organizer/users', org.security, body)).status).toBe(403);
    const { eventId: _omit, ...withoutEvent } = body;
    expect((await post('/api/event-organizer/users', org.organizer, withoutEvent)).body.error.details.fields.eventId).toBe('Select the event.');
    expect(await prisma.user.count({ where: { email: 'sam@example.test' } })).toBe(0);

    const created = await post('/api/event-organizer/users', org.organizer, body);
    expect(created.status).toBe(201);
    expect(created.body.member).toMatchObject({
      role: 'event_security',
      status: 'active',
      assignedGate: 'Main Entrance',
      user: { fullName: 'Officer Sam Okon', email: 'sam@example.test' },
      event: { id: org.summitId },
      checkIns: 0,
    });
    expect(JSON.stringify(created.body)).not.toContain('starter passphrase');

    const session = await request(app).post('/api/auth/login').send({ identifier: 'sam@example.test', password: 'starter passphrase 1' });
    expect(session.body.user.mustChangePassword).toBe(true);
    expect(session.body.activeMembership).toMatchObject({ role: 'event_security', canEnter: true, event: { id: org.summitId, title: 'Developers Summit' } });
    const guest = await invite(org, org.summitId);
    // Nothing works until the officer has chosen their own password.
    const tooEarly = await post(`/api/event/gate/invitations/${guest.id}/check-in`, session.body.accessToken);
    expect(tooEarly.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    const chosen = await post('/api/profile/change-password', session.body.accessToken, { currentPassword: 'starter passphrase 1', newPassword: 'my own door passphrase' });
    expect(chosen.status).toBe(200);
    expect((await post(`/api/event/gate/invitations/${guest.id}/check-in`, session.body.accessToken)).status).toBe(200);
  });

  it('leaves an officer with no assignment unable to work any door', async () => {
    await prisma.membership.update({ where: { id: org.securityMembershipId }, data: { eventId: null } });
    const guest = await invite(org, org.weddingId);

    expect((await get('/api/event/events', org.security)).body.events).toEqual([]);
    const lookup = await post('/api/event/gate/lookup', org.security, { code: guest.code });
    expect(lookup.status).toBe(403);
    expect(lookup.body.error.code).toBe('NO_EVENT_ASSIGNED');
    expect((await post(`/api/event/gate/invitations/${guest.id}/check-in`, org.security)).status).toBe(403);
    expect((await get('/api/event/dashboard', org.security)).body.event).toBeNull();
  });
});

describe('access rules', () => {
  it('keeps estate and school accounts, and suspended staff, out of event routes', async () => {
    await prisma.membership.update({ where: { id: org.securityMembershipId }, data: { status: 'suspended' } });
    const suspended = await get('/api/event/events', org.security);
    expect(suspended.status).toBe(403);
    expect(suspended.body.error.code).toBe('ACCOUNT_NOT_ACTIVE');

    const user = await prisma.user.create({ data: { fullName: 'Estate Admin', email: 'admin@estate.test', passwordHash } });
    const estate = await prisma.organization.create({
      data: { type: 'estate', name: 'Some Estate', address: 'x', city: 'y', totalHouses: 1, status: 'active', createdById: user.id },
    });
    await prisma.membership.create({ data: { userId: user.id, organizationId: estate.id, role: 'estate_admin', status: 'active' } });
    const estateAdmin = await signIn('admin@estate.test');

    for (const path of ['/api/event/events', '/api/event/dashboard', `/api/event/events/${org.weddingId}`, `/api/event/events/${org.weddingId}/invitations`, '/api/event-organizer/members']) {
      const res = await get(path, estateAdmin);
      expect(res.status, path).toBe(403);
      expect(res.body.error.code).toBe('INSUFFICIENT_ROLE');
    }
    expect((await get('/api/estate/passes', org.organizer)).status).toBe(403);
    expect((await get('/api/school/students', org.organizer)).status).toBe(403);
  });
});
