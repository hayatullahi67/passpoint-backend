import { Router } from 'express';
import { z } from 'zod';
import { requestContext } from '../../lib/audit.js';
import { prisma } from '../../lib/prisma.js';
import { authenticate, authOf, requireRole, scopeOf } from '../../middleware/authenticate.js';
import { gateLimiter } from '../../middleware/rateLimiters.js';
import { idParam, parse } from '../../middleware/validate.js';
import { normalizePhone } from '../auth/auth.schemas.js';
import * as estate from './estate.service.js';

/**
 * Day-to-day estate work: visitor codes, the gate, the gate log, dashboard
 * numbers and notices. Every route needs a signed-in estate account, and the
 * estate always comes from the verified token.
 */
export const estateRouter = Router();

estateRouter.use(authenticate);

const anyEstateRole = requireRole('estate_admin', 'resident', 'estate_security');
const canIssueCodes = requireRole('estate_admin', 'resident');
const gateStaff = requireRole('estate_security');
const gateOrAdmin = requireRole('estate_security', 'estate_admin');

const page = z.coerce.number().int().min(1).max(1000).default(1);
const search = z.string().trim().min(1).max(100).optional();

// ---------------------------------------------------------------------------
// Visitor codes
// ---------------------------------------------------------------------------

const dateTime = (label: string) =>
  z.iso
    .datetime({ offset: true, error: `${label} must be a date and time, e.g. 2026-10-11T09:00:00Z.` })
    .transform((value) => new Date(value));

const passFields = {
  visitorName: z.string('Visitor name is required.').trim().min(2, 'Visitor name is required.').max(120),
  /** Optional. */
  phone: z
    .string()
    .transform(normalizePhone)
    .pipe(z.string().regex(/^\+?[0-9]{7,15}$/, 'Enter a valid phone number.'))
    .optional(),
  purpose: z
    .enum(['personal', 'delivery', 'maintenance', 'event_guest', 'other'], 'Select the purpose of the visit.')
    .default('personal'),
  validFrom: dateTime('Valid from'),
  validTo: dateTime('Valid until'),
};

// A resident's code is always for their own house, so they send no house.
const residentPassSchema = z.strictObject(passFields);
// The admin chooses which house the visitor is going to.
const adminPassSchema = z.strictObject({
  ...passFields,
  houseId: z.number('Select the house being visited.').int().positive('Select the house being visited.'),
});

/** POST /api/estate/passes : create a visitor code. */
estateRouter.post('/passes', canIssueCodes, async (req, res) => {
  const scope = scopeOf(req);
  const input = parse(scope.role === 'estate_admin' ? adminPassSchema : residentPassSchema, req.body);
  res.status(201).json(await estate.createPass(authOf(req), scope, input, requestContext(req)));
});

const listPassesSchema = z.strictObject({
  status: z.enum(['active', 'expired', 'checked_in', 'checked_out', 'revoked']).optional(),
  search,
  page,
});

/** GET /api/estate/passes?status=&search=&page= : codes the caller may see. */
estateRouter.get('/passes', anyEstateRole, async (req, res) => {
  res.json(await estate.listPasses(scopeOf(req), parse(listPassesSchema, req.query)));
});

/** GET /api/estate/passes/:passId */
estateRouter.get('/passes/:passId', anyEstateRole, async (req, res) => {
  res.json(await estate.getPass(scopeOf(req), idParam(req.params['passId'], 'pass')));
});

/** POST /api/estate/passes/:passId/revoke : cancel an unused code. */
estateRouter.post('/passes/:passId/revoke', canIssueCodes, async (req, res) => {
  const passId = idParam(req.params['passId'], 'pass');
  res.json(await estate.revokePass(authOf(req), scopeOf(req), passId, requestContext(req)));
});

/** POST /api/estate/passes/:passId/exit-code : a new exit code for a visitor who is inside. */
estateRouter.post('/passes/:passId/exit-code', canIssueCodes, async (req, res) => {
  const passId = idParam(req.params['passId'], 'pass');
  res.json(await estate.createExitCode(authOf(req), scopeOf(req), passId, requestContext(req)));
});

// ---------------------------------------------------------------------------
// Gate
// ---------------------------------------------------------------------------

const lookupSchema = z.strictObject({
  code: z.string('Enter the visitor code.').trim().min(1, 'Enter the visitor code.').max(200),
});

/** POST /api/estate/gate/lookup : step one, check a scanned or typed code. */
estateRouter.post('/gate/lookup', gateLimiter, gateStaff, async (req, res) => {
  const { code } = parse(lookupSchema, req.body);
  res.json(await estate.lookupCode(authOf(req), scopeOf(req), code));
});

/** POST /api/estate/gate/passes/:passId/admit : step two, let the visitor in. */
estateRouter.post('/gate/passes/:passId/admit', gateLimiter, gateStaff, async (req, res) => {
  const passId = idParam(req.params['passId'], 'pass');
  res.json(await estate.admitVisitor(authOf(req), scopeOf(req), passId, requestContext(req)));
});

const denySchema = z.strictObject({
  reason: z.string().trim().min(1).max(100).optional(),
});

/** POST /api/estate/gate/passes/:passId/deny : the officer refuses entry. */
estateRouter.post('/gate/passes/:passId/deny', gateLimiter, gateStaff, async (req, res) => {
  const passId = idParam(req.params['passId'], 'pass');
  const { reason } = parse(denySchema, req.body);
  res.json(await estate.denyVisitor(authOf(req), scopeOf(req), passId, reason));
});

const letOutSchema = z.strictObject({
  code: z.string('Enter or scan the exit code.').trim().min(1, 'Enter or scan the exit code.').max(200),
});

/** POST /api/estate/gate/passes/:passId/let-out : the visitor leaves with the exit code they showed. */
estateRouter.post('/gate/passes/:passId/let-out', gateLimiter, gateStaff, async (req, res) => {
  const passId = idParam(req.params['passId'], 'pass');
  const { code } = parse(letOutSchema, req.body);
  res.json(await estate.letOutVisitor(authOf(req), scopeOf(req), passId, code, requestContext(req)));
});

const checkOutSchema = z.strictObject({
  reason: z
    .string('Say why the visitor is leaving without an exit code.')
    .trim()
    .min(3, 'Say why the visitor is leaving without an exit code.')
    .max(100),
});

/** POST /api/estate/gate/passes/:passId/checkout : the visitor leaves without an exit code; a reason is required. */
estateRouter.post('/gate/passes/:passId/checkout', gateLimiter, gateOrAdmin, async (req, res) => {
  const passId = idParam(req.params['passId'], 'pass');
  const { reason } = parse(checkOutSchema, req.body);
  res.json(await estate.checkOutVisitor(authOf(req), scopeOf(req), passId, reason, requestContext(req)));
});

// ---------------------------------------------------------------------------
// Gate log, dashboard, notices
// ---------------------------------------------------------------------------

const listLogsSchema = z.strictObject({
  action: z.enum(['entry', 'exit']).optional(),
  result: z.enum(['success', 'denied']).optional(),
  search,
  page,
});

/** GET /api/estate/logs?action=&result=&search=&page= */
estateRouter.get('/logs', anyEstateRole, async (req, res) => {
  res.json(await estate.listGateLogs(scopeOf(req), parse(listLogsSchema, req.query)));
});

/** GET /api/estate/dashboard : the counters for the caller's role. */
estateRouter.get('/dashboard', anyEstateRole, async (req, res) => {
  res.json(await estate.getDashboard(scopeOf(req)));
});

/** GET /api/estate/notices?page= : messages from the estate admin. */
estateRouter.get('/notices', anyEstateRole, async (req, res) => {
  const { page: pageNumber } = parse(z.strictObject({ page }), req.query);
  const where = { organizationId: scopeOf(req).organizationId };
  const [total, notices] = await Promise.all([
    prisma.notice.count({ where }),
    prisma.notice.findMany({
      where,
      orderBy: { id: 'desc' },
      skip: (pageNumber - 1) * estate.PAGE_SIZE,
      take: estate.PAGE_SIZE,
      select: { id: true, title: true, message: true, createdAt: true, createdBy: { select: { fullName: true } } },
    }),
  ]);
  res.json({
    notices: notices.map(({ createdBy, ...notice }) => ({ ...notice, postedBy: createdBy.fullName })),
    page: pageNumber,
    pageSize: estate.PAGE_SIZE,
    total,
  });
});
