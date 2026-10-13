import { Router } from 'express';
import { z } from 'zod';
import { organizationTypeCatalogue, type OrganizationTypeKey } from '../../config/organizationTypes.js';
import { notFound } from '../../lib/errors.js';
import { prisma } from '../../lib/prisma.js';
import { directoryLimiter } from '../../middleware/rateLimiters.js';
import { idParam, parse } from '../../middleware/validate.js';
import { SCHOOL_TYPES } from '../auth/auth.schemas.js';

/**
 * Public lists the sign-up form fills its dropdowns from. They are open to
 * people who do not have an account yet, so they return only what is needed
 * to recognise and pick an entry: never members, contacts or occupants.
 */

export const metaRouter = Router();

/** The fixed organisation types, the roles inside each, and the school types. */
metaRouter.get('/organization-types', (_req, res) => {
  res.json({ organizationTypes: organizationTypeCatalogue(), schoolTypes: SCHOOL_TYPES });
});

const listQuerySchema = z.strictObject({
  search: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).max(500).default(1),
});

const PAGE_SIZE = 20;

/** Active organisations of one type, searchable by name, 20 per page. */
async function listActive<Select extends Record<string, true>>(
  type: OrganizationTypeKey,
  query: unknown,
  select: Select,
) {
  const { search, page } = parse(listQuerySchema, query);
  const where = {
    type,
    status: 'active' as const,
    ...(search ? { name: { contains: search, mode: 'insensitive' as const } } : {}),
  };
  const [total, items] = await Promise.all([
    prisma.organization.count({ where }),
    prisma.organization.findMany({
      where,
      orderBy: { name: 'asc' },
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      select: { id: true, name: true, ...select },
    }),
  ]);
  return { items, page, pageSize: PAGE_SIZE, total };
}

/** Confirms the id is an active organisation of the expected type before listing what is inside it. */
async function assertActive(id: number, type: OrganizationTypeKey, label: string): Promise<void> {
  const organization = await prisma.organization.findFirst({
    where: { id, type, status: 'active' },
    select: { id: true },
  });
  if (!organization) throw notFound('ORGANIZATION_NOT_FOUND', `That ${label} was not found.`);
}

// ---------------------------------------------------------------------------
// Estates: estate -> streets -> houses
// ---------------------------------------------------------------------------

export const estatesRouter = Router();
estatesRouter.use(directoryLimiter);

/** GET /api/estates?search=&page= */
estatesRouter.get('/', async (req, res) => {
  const { items, ...paging } = await listActive('estate', req.query, { address: true, city: true });
  res.json({ estates: items, ...paging });
});

/** GET /api/estates/:estateId/streets */
estatesRouter.get('/:estateId/streets', async (req, res) => {
  const estateId = idParam(req.params['estateId'], 'estate');
  await assertActive(estateId, 'estate', 'estate');

  const streets = await prisma.street.findMany({
    where: { organizationId: estateId },
    orderBy: { name: 'asc' },
    select: { id: true, name: true, _count: { select: { houses: true } } },
  });
  res.json({
    streets: streets.map((street) => ({ id: street.id, name: street.name, houseCount: street._count.houses })),
  });
});

/** GET /api/estates/:estateId/streets/:streetId/houses */
estatesRouter.get('/:estateId/streets/:streetId/houses', async (req, res) => {
  const estateId = idParam(req.params['estateId'], 'estate');
  const streetId = idParam(req.params['streetId'], 'street');
  await assertActive(estateId, 'estate', 'estate');

  // The street must be inside the estate in the URL, not just exist somewhere.
  const street = await prisma.street.findFirst({
    where: { id: streetId, organizationId: estateId },
    select: { id: true, name: true },
  });
  if (!street) throw notFound('STREET_NOT_FOUND', 'That street was not found in this estate.');

  const houses = await prisma.house.findMany({
    where: { streetId },
    orderBy: { number: 'asc' },
    select: { id: true, number: true },
  });
  res.json({ street, houses });
});

// ---------------------------------------------------------------------------
// Schools: school -> classes
// ---------------------------------------------------------------------------

export const schoolsRouter = Router();
schoolsRouter.use(directoryLimiter);

/** GET /api/schools?search=&page= */
schoolsRouter.get('/', async (req, res) => {
  const { items, ...paging } = await listActive('school', req.query, { schoolType: true, address: true });
  res.json({
    schools: items.map(({ address, ...school }) => ({ ...school, location: address })),
    ...paging,
  });
});

/** GET /api/schools/:schoolId/classes */
schoolsRouter.get('/:schoolId/classes', async (req, res) => {
  const schoolId = idParam(req.params['schoolId'], 'school');
  await assertActive(schoolId, 'school', 'school');

  const classes = await prisma.schoolClass.findMany({
    where: { organizationId: schoolId },
    orderBy: { name: 'asc' },
    select: { id: true, name: true },
  });
  res.json({ classes });
});

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export const eventsRouter = Router();
eventsRouter.use(directoryLimiter);

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * GET /api/events?search=&page= : events that security staff can register
 * for. Only active events of activated organisers, and not ones long past.
 */
eventsRouter.get('/', async (req, res) => {
  const { search, page } = parse(listQuerySchema, req.query);
  const where = {
    status: 'active' as const,
    startsAt: { gte: new Date(Date.now() - DAY_MS) },
    organization: { type: 'event' as const, status: 'active' as const },
    ...(search ? { OR: [{ title: { contains: search, mode: 'insensitive' as const } }, { organization: { name: { contains: search, mode: 'insensitive' as const } } }] } : {}),
  };
  const [total, events] = await Promise.all([
    prisma.event.count({ where }),
    prisma.event.findMany({
      where,
      orderBy: { startsAt: 'asc' },
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      select: {
        id: true,
        title: true,
        type: true,
        startsAt: true,
        venue: true,
        organization: { select: { id: true, name: true } },
      },
    }),
  ]);
  res.json({
    events: events.map(({ organization, ...event }) => ({ ...event, organizer: organization })),
    page,
    pageSize: PAGE_SIZE,
    total,
  });
});
