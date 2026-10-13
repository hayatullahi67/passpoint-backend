import type { NextFunction, Request, Response } from 'express';
import type { RoleKey } from '../config/organizationTypes.js';
import { forbidden, unauthorized } from '../lib/errors.js';
import { prisma } from '../lib/prisma.js';
import { verifyAccessToken, type AuthContext, type MembershipScope } from '../modules/auth/tokens.js';

/** Requires a valid access token in the Authorization header. */
export function authenticate(req: Request, _res: Response, next: NextFunction): void {
  const header = req.get('authorization');
  const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : null;
  const auth = token ? verifyAccessToken(token) : null;
  if (!auth) throw unauthorized('INVALID_ACCESS_TOKEN', 'Your session has expired. Sign in again.');
  req.auth = auth;
  next();
}

/** The verified caller. Only valid on routes behind `authenticate`. */
export function authOf(req: Request): AuthContext {
  if (!req.auth) throw unauthorized();
  return req.auth;
}

/** The organisation and role the caller is acting as. Only valid behind `requireRole`. */
export function scopeOf(req: Request): MembershipScope {
  const scope = authOf(req).scope;
  if (!scope) throw forbidden('NO_ACCOUNT_SELECTED', 'Choose which account to use first.');
  return scope;
}

/**
 * Requires the caller to be acting in one of the given roles. The membership
 * and organisation are re-read from the database, so a suspension takes
 * effect immediately rather than when the access token expires.
 */
export function requireRole(...roles: RoleKey[]) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    const auth = authOf(req);
    const scope = scopeOf(req);
    if (!roles.includes(scope.role)) {
      throw forbidden('INSUFFICIENT_ROLE', 'Your role does not allow this action.');
    }

    const membership = await prisma.membership.findUnique({
      where: { id: scope.membershipId },
      include: { organization: { select: { status: true } }, user: { select: { status: true } } },
    });
    const stillValid =
      membership &&
      membership.userId === auth.userId &&
      membership.organizationId === scope.organizationId &&
      membership.role === scope.role &&
      membership.status === 'active' &&
      membership.organization.status === 'active' &&
      membership.user.status === 'active';
    if (!stillValid) throw forbidden('ACCOUNT_NOT_ACTIVE', 'This account is no longer active.');

    next();
  };
}

/** Requires a platform super admin, confirmed against the database. */
export async function requireSuperAdmin(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const auth = authOf(req);
  const user = auth.isSuperAdmin
    ? await prisma.user.findUnique({ where: { id: auth.userId }, select: { isSuperAdmin: true, status: true } })
    : null;
  if (!user?.isSuperAdmin || user.status !== 'active') {
    throw forbidden('SUPER_ADMIN_ONLY', 'Only a platform super admin can do this.');
  }
  next();
}
