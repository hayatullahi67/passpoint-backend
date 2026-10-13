import { Router } from 'express';
import { z } from 'zod';
import { requestContext } from '../../lib/audit.js';
import { authenticate, authOf, requireRole, scopeOf } from '../../middleware/authenticate.js';
import { gateLimiter } from '../../middleware/rateLimiters.js';
import { idParam, parse } from '../../middleware/validate.js';
import { emailSchema, phoneSchema } from '../auth/auth.schemas.js';
import * as events from './event.service.js';

/**
 * Events, guest lists and the door. The organiser manages every event of
 * theirs; a security officer works only the event they are assigned to.
 * The organiser always comes from the verified token.
 */
export const eventRouter = Router();

eventRouter.use(authenticate);

const anyEventRole = requireRole('event_organizer', 'event_security');
const organizer = requireRole('event_organizer');

const page = z.coerce.number().int().min(1).max(1000).default(1);
const search = z.string().trim().min(1).max(100).optional();
const atLeastOne = (value: Record<string, unknown>) => Object.values(value).some((field) => field !== undefined);

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

const EVENT_TYPES = ['wedding', 'conference', 'concert', 'private_party', 'corporate_gala', 'other'] as const;

const eventFields = {
  title: z.string('Event name is required.').trim().min(2, 'Event name is required.').max(150),
  type: z.enum(EVENT_TYPES, 'Select the event type.'),
  startsAt: z.iso
    .datetime({ offset: true, error: 'Event date and time must look like 2026-12-18T17:00:00Z.' })
    .transform((value) => new Date(value)),
  venue: z.string('Venue is required.').trim().min(2, 'Venue is required.').max(255),
  capacity: z
    .number('Expected capacity is required.')
    .int('Capacity must be a whole number.')
    .min(1, 'Capacity must be at least 1.')
    .max(1_000_000),
};

const createEventSchema = z.strictObject({ ...eventFields, type: eventFields.type.default('other') });

/** POST /api/event/events : the organiser creates an event. */
eventRouter.post('/events', organizer, async (req, res) => {
  const input = parse(createEventSchema, req.body);
  res.status(201).json(await events.createEvent(authOf(req), scopeOf(req), input, requestContext(req)));
});

const listEventsSchema = z.strictObject({
  status: z.enum(['active', 'cancelled', 'completed']).optional(),
  search,
  page,
});

/** GET /api/event/events?status=&search=&page= : the organiser's events, or a security officer's one event. */
eventRouter.get('/events', anyEventRole, async (req, res) => {
  res.json(await events.listEvents(scopeOf(req), parse(listEventsSchema, req.query)));
});

/** GET /api/event/events/:eventId : one event with its head counts. */
eventRouter.get('/events/:eventId', anyEventRole, async (req, res) => {
  res.json(await events.getEvent(scopeOf(req), idParam(req.params['eventId'], 'event')));
});

const updateEventSchema = z
  .strictObject({
    title: eventFields.title.optional(),
    type: eventFields.type.optional(),
    startsAt: eventFields.startsAt.optional(),
    venue: eventFields.venue.optional(),
    capacity: eventFields.capacity.optional(),
    status: z.enum(['active', 'cancelled', 'completed'], 'Status must be active, cancelled or completed.').optional(),
  })
  .refine(atLeastOne, 'Send at least one field to change.');

/** PATCH /api/event/events/:eventId : edit an event, or cancel or complete it. */
eventRouter.patch('/events/:eventId', organizer, async (req, res) => {
  const eventId = idParam(req.params['eventId'], 'event');
  const input = parse(updateEventSchema, req.body);
  res.json(await events.updateEvent(authOf(req), scopeOf(req), eventId, input, requestContext(req)));
});

// ---------------------------------------------------------------------------
// Invitations
// ---------------------------------------------------------------------------

const CATEGORIES = ['regular', 'vip', 'vvip', 'vendor', 'staff'] as const;

const guestName = z.string('Guest name is required.').trim().min(2, 'Guest name is required.').max(120);
const guestsAllowed = z
  .number()
  .int('Extra guests must be a whole number.')
  .min(0, 'Extra guests cannot be negative.')
  .max(50, 'One invitation can bring at most 50 extra guests.');
const tableAssignment = z.string().trim().min(1).max(80);
const notes = z.string().trim().min(1).max(500);
const category = z.enum(CATEGORIES, 'Select the guest category.');

const createInvitationSchema = z.strictObject({
  guestName,
  phone: phoneSchema.optional(),
  email: emailSchema.optional(),
  guestsAllowed: guestsAllowed.default(0),
  tableAssignment: tableAssignment.optional(),
  category: category.default('regular'),
  notes: notes.optional(),
});

/** POST /api/event/events/:eventId/invitations : invite a guest. */
eventRouter.post('/events/:eventId/invitations', organizer, async (req, res) => {
  const eventId = idParam(req.params['eventId'], 'event');
  const input = parse(createInvitationSchema, req.body);
  res.status(201).json(await events.createInvitation(authOf(req), scopeOf(req), eventId, input, requestContext(req)));
});

const listInvitationsSchema = z.strictObject({
  status: z.enum(['invited', 'checked_in', 'cancelled']).optional(),
  category: z.enum(CATEGORIES).optional(),
  search,
  page,
});

/** GET /api/event/events/:eventId/invitations?status=&category=&search=&page= : the guest list. */
eventRouter.get('/events/:eventId/invitations', anyEventRole, async (req, res) => {
  const eventId = idParam(req.params['eventId'], 'event');
  res.json(await events.listInvitations(scopeOf(req), eventId, parse(listInvitationsSchema, req.query)));
});

/** GET /api/event/invitations/:invitationId */
eventRouter.get('/invitations/:invitationId', anyEventRole, async (req, res) => {
  res.json(await events.getInvitation(scopeOf(req), idParam(req.params['invitationId'], 'invitation')));
});

// Null clears an optional field.
const updateInvitationSchema = z
  .strictObject({
    guestName: guestName.optional(),
    phone: phoneSchema.nullable().optional(),
    email: emailSchema.nullable().optional(),
    guestsAllowed: guestsAllowed.optional(),
    tableAssignment: tableAssignment.nullable().optional(),
    category: category.optional(),
    notes: notes.nullable().optional(),
  })
  .refine(atLeastOne, 'Send at least one field to change.');

/** PATCH /api/event/invitations/:invitationId */
eventRouter.patch('/invitations/:invitationId', organizer, async (req, res) => {
  const invitationId = idParam(req.params['invitationId'], 'invitation');
  const input = parse(updateInvitationSchema, req.body);
  res.json(await events.updateInvitation(authOf(req), scopeOf(req), invitationId, input, requestContext(req)));
});

/** POST /api/event/invitations/:invitationId/cancel : withdraw an unused invitation. */
eventRouter.post('/invitations/:invitationId/cancel', organizer, async (req, res) => {
  const invitationId = idParam(req.params['invitationId'], 'invitation');
  res.json(await events.cancelInvitation(authOf(req), scopeOf(req), invitationId, requestContext(req)));
});

// ---------------------------------------------------------------------------
// The door
// ---------------------------------------------------------------------------

const lookupSchema = z.strictObject({
  code: z.string('Enter or scan the invitation code.').trim().min(1, 'Enter or scan the invitation code.').max(200),
  /** The organiser says which event; a security officer's event is the one they are assigned to. */
  eventId: z.number().int().positive().optional(),
});

/** POST /api/event/gate/lookup : step one, check a scanned or typed code. */
eventRouter.post('/gate/lookup', gateLimiter, anyEventRole, async (req, res) => {
  const { code, eventId } = parse(lookupSchema, req.body);
  res.json(await events.lookupCode(authOf(req), scopeOf(req), code, eventId));
});

/** POST /api/event/gate/invitations/:invitationId/check-in : step two, let the guest in. */
eventRouter.post('/gate/invitations/:invitationId/check-in', gateLimiter, anyEventRole, async (req, res) => {
  const invitationId = idParam(req.params['invitationId'], 'invitation');
  res.json(await events.checkInGuest(authOf(req), scopeOf(req), invitationId, requestContext(req)));
});

const denySchema = z.strictObject({ reason: z.string().trim().min(1).max(100).optional() });

/** POST /api/event/gate/invitations/:invitationId/deny : refuse entry; the invitation stays usable. */
eventRouter.post('/gate/invitations/:invitationId/deny', gateLimiter, anyEventRole, async (req, res) => {
  const invitationId = idParam(req.params['invitationId'], 'invitation');
  const { reason } = parse(denySchema, req.body);
  res.json(await events.denyGuest(authOf(req), scopeOf(req), invitationId, reason));
});

/** POST /api/event/gate/invitations/:invitationId/undo : the organiser reverses a mistaken check-in. */
eventRouter.post('/gate/invitations/:invitationId/undo', organizer, async (req, res) => {
  const invitationId = idParam(req.params['invitationId'], 'invitation');
  res.json(await events.undoCheckIn(authOf(req), scopeOf(req), invitationId, requestContext(req)));
});

// ---------------------------------------------------------------------------
// Door log, dashboard
// ---------------------------------------------------------------------------

const listLogsSchema = z.strictObject({ result: z.enum(['success', 'denied']).optional(), search, page });

/** GET /api/event/events/:eventId/logs?result=&search=&page= */
eventRouter.get('/events/:eventId/logs', anyEventRole, async (req, res) => {
  const eventId = idParam(req.params['eventId'], 'event');
  res.json(await events.listDoorLogs(scopeOf(req), eventId, parse(listLogsSchema, req.query)));
});

const dashboardSchema = z.strictObject({ eventId: z.coerce.number().int().positive().optional() });

/** GET /api/event/dashboard?eventId= : the counters for the caller's role. */
eventRouter.get('/dashboard', anyEventRole, async (req, res) => {
  const { eventId } = parse(dashboardSchema, req.query);
  res.json(await events.getDashboard(authOf(req), scopeOf(req), eventId));
});
