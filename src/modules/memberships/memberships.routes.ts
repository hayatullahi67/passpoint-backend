import { Router } from 'express';
import { z } from 'zod';
import { describeRole, ORGANIZATION_ADMIN_ROLES } from '../../config/organizationTypes.js';
import { audit, requestContext } from '../../lib/audit.js';
import { conflict, notFound } from '../../lib/errors.js';
import { features } from '../../lib/features.js';
import { notifyUsers } from '../../lib/notify.js';
import { prisma } from '../../lib/prisma.js';
import { authenticate, authOf, requireRole, scopeOf } from '../../middleware/authenticate.js';
import { idParam, parse } from '../../middleware/validate.js';
import { parseRegistration } from '../auth/auth.schemas.js';
import { addRegistration } from '../auth/auth.service.js';

export const membershipsRouter = Router();

membershipsRouter.use(authenticate);

/** Signed-in user registers for another organisation or role. */
membershipsRouter.post('/', async (req, res) => {
  const input = parseRegistration(req.body);
  res.status(201).json(await addRegistration(authOf(req), input, requestContext(req)));
});

// ---------------------------------------------------------------------------
// Organisation admin: review the people who registered for my organisation
// ---------------------------------------------------------------------------

const listQuerySchema = z.strictObject({
  status: z.enum(['pending', 'active', 'rejected', 'suspended']).default('pending'),
});

membershipsRouter.get('/organization', requireRole(...ORGANIZATION_ADMIN_ROLES), async (req, res) => {
  const { status } = parse(listQuerySchema, req.query);
  const scope = scopeOf(req);

  // The organisation comes from the verified token, never from the request.
  const memberships = await prisma.membership.findMany({
    where: {
      organizationId: scope.organizationId,
      status,
      // Sign-ups that never confirmed their email do not reach the approval queue.
      ...(status === 'pending' && features.requireEmailVerification ? { user: { emailVerifiedAt: { not: null } } } : {}),
    },
    orderBy: { createdAt: 'desc' },
    include: {
      user: { select: { id: true, fullName: true, email: true, phone: true } },
      house: { select: { id: true, number: true, street: { select: { id: true, name: true } } } },
      schoolClass: { select: { id: true, name: true } },
    },
  });

  res.json({
    memberships: memberships.map((membership) => ({
      id: membership.id,
      role: membership.role,
      roleLabel: describeRole(scope.organizationType, membership.role),
      status: membership.status,
      house: membership.house,
      class: membership.schoolClass,
      user: membership.user,
      createdAt: membership.createdAt,
      reviewedAt: membership.reviewedAt,
    })),
  });
});

const reviewSchema = z.strictObject({
  status: z.enum(['active', 'rejected', 'suspended']),
});

membershipsRouter.patch('/organization/:membershipId', requireRole(...ORGANIZATION_ADMIN_ROLES), async (req, res) => {
  const membershipId = idParam(req.params['membershipId'], 'membership');
  const { status } = parse(reviewSchema, req.body);
  const auth = authOf(req);
  const scope = scopeOf(req);

  if (status === 'active' && features.requireEmailVerification) {
    const applicant = await prisma.membership.findFirst({
      where: { id: membershipId, organizationId: scope.organizationId },
      select: { user: { select: { emailVerifiedAt: true } } },
    });
    if (applicant && !applicant.user.emailVerifiedAt) {
      throw conflict('EMAIL_NOT_VERIFIED', 'This person has not confirmed their email address yet.');
    }
  }

  // Scoped to my organisation in the query itself: a membership id from
  // another estate or school simply does not match. Admins cannot be
  // changed here; that is the super admin's call.
  const updated = await prisma.membership.updateMany({
    where: {
      id: membershipId,
      organizationId: scope.organizationId,
      role: { notIn: ORGANIZATION_ADMIN_ROLES },
    },
    data: { status, reviewedById: auth.userId, reviewedAt: new Date() },
  });
  if (updated.count === 0) throw notFound('MEMBERSHIP_NOT_FOUND', 'That registration was not found.');

  if (status !== 'active') {
    // Losing access ends any session currently acting as this membership.
    await prisma.refreshToken.updateMany({
      where: { membershipId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  const reviewed = await prisma.membership.findUnique({
    where: { id: membershipId },
    select: { userId: true, role: true, organization: { select: { name: true } } },
  });
  if (reviewed) {
    const roleLabel = describeRole(scope.organizationType, reviewed.role);
    await notifyUsers([reviewed.userId], {
      type: `membership.${status === 'active' ? 'approved' : status}`,
      title: status === 'active' ? 'Your registration was approved' : `Your registration was ${status}`,
      body:
        status === 'active'
          ? `You can now use PassPoint as ${roleLabel} at ${reviewed.organization.name}.`
          : `Your registration as ${roleLabel} at ${reviewed.organization.name} was ${status}.`,
      organizationId: scope.organizationId,
      data: { membershipId },
    });
  }
  void audit('membership.reviewed', requestContext(req), { userId: auth.userId, metadata: { membershipId, status } });
  res.json({ membership: { id: membershipId, status } });
});

// ---------------------------------------------------------------------------
// Organisation admin: residents asking to move house, teachers to change class
// ---------------------------------------------------------------------------

const placeSelect = {
  house: { select: { id: true, number: true, street: { select: { id: true, name: true } } } },
  schoolClass: { select: { id: true, name: true } },
  requestedHouse: { select: { id: true, number: true, street: { select: { id: true, name: true } } } },
  requestedClass: { select: { id: true, name: true } },
} as const;

/** GET /api/memberships/organization/change-requests : moves waiting for my decision. */
membershipsRouter.get('/organization/change-requests', requireRole(...ORGANIZATION_ADMIN_ROLES), async (req, res) => {
  const scope = scopeOf(req);
  const requests = await prisma.membership.findMany({
    where: {
      organizationId: scope.organizationId,
      OR: [{ requestedHouseId: { not: null } }, { requestedClassId: { not: null } }],
    },
    orderBy: { changeRequestedAt: 'asc' },
    include: { user: { select: { id: true, fullName: true, email: true, phone: true } }, ...placeSelect },
  });

  res.json({
    changeRequests: requests.map((membership) => ({
      membershipId: membership.id,
      role: membership.role,
      roleLabel: describeRole(scope.organizationType, membership.role),
      user: membership.user,
      requestedAt: membership.changeRequestedAt,
      current: { house: membership.house, class: membership.schoolClass },
      requested: { house: membership.requestedHouse, class: membership.requestedClass },
    })),
  });
});

const decisionSchema = z.strictObject({
  decision: z.enum(['approve', 'reject'], 'Decision must be approve or reject.'),
});

/** PATCH /api/memberships/organization/:membershipId/change-request : approve or reject a move. */
membershipsRouter.patch(
  '/organization/:membershipId/change-request',
  requireRole(...ORGANIZATION_ADMIN_ROLES),
  async (req, res) => {
    const membershipId = idParam(req.params['membershipId'], 'membership');
    const { decision } = parse(decisionSchema, req.body);
    const auth = authOf(req);
    const scope = scopeOf(req);

    await prisma.$transaction(async (tx) => {
      // Limited to my organisation: a request from another estate or school does not match.
      const membership = await tx.membership.findFirst({
        where: {
          id: membershipId,
          organizationId: scope.organizationId,
          OR: [{ requestedHouseId: { not: null } }, { requestedClassId: { not: null } }],
        },
      });
      if (!membership) throw notFound('CHANGE_REQUEST_NOT_FOUND', 'That change request was not found.');

      await tx.membership.update({
        where: { id: membership.id },
        data: {
          ...(decision === 'approve'
            ? {
                houseId: membership.requestedHouseId ?? membership.houseId,
                classId: membership.requestedClassId ?? membership.classId,
              }
            : {}),
          requestedHouseId: null,
          requestedClassId: null,
          changeRequestedAt: null,
        },
      });
    });

    const decided = await prisma.membership.findUnique({ where: { id: membershipId }, select: { userId: true } });
    await notifyUsers([decided?.userId], {
      type: `change_request.${decision === 'approve' ? 'approved' : 'rejected'}`,
      title: decision === 'approve' ? 'Your change was approved' : 'Your change was not approved',
      body:
        decision === 'approve'
          ? 'Your admin approved the change you asked for. Your profile is up to date.'
          : 'Your admin did not approve the change you asked for. Nothing was changed.',
      organizationId: scope.organizationId,
      data: { membershipId },
    });
    void audit('membership.change_request_decided', requestContext(req), {
      userId: auth.userId,
      metadata: { membershipId, decision },
    });
    res.json({ membershipId, decision: decision === 'approve' ? 'approved' : 'rejected' });
  },
);
