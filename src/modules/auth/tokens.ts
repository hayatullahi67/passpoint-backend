import { createHash, randomBytes } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';
import type { OrganizationTypeKey, RoleKey } from '../../config/organizationTypes.js';

const ISSUER = 'passpoint-api';
const AUDIENCE = 'passpoint-app';
// Pinned so a forged token cannot pick a weaker algorithm (or "none").
const ALGORITHM = 'HS256' as const;

/** The organisation and role a session is currently acting as. */
export interface MembershipScope {
  membershipId: number;
  organizationId: number;
  organizationType: OrganizationTypeKey;
  role: RoleKey;
}

/** Who a verified access token says the caller is. */
export interface AuthContext {
  userId: number;
  /** Refresh-token family (one per sign-in) this access token came from. */
  sessionId: string;
  isSuperAdmin: boolean;
  /** Absent until the user has chosen which account to use. */
  scope: MembershipScope | null;
}

interface AccessTokenClaims {
  sub: string;
  sid: string;
  sa?: true;
  mid?: number;
  oid?: number;
  otype?: OrganizationTypeKey;
  role?: RoleKey;
}

export function signAccessToken(auth: AuthContext): string {
  const claims: Omit<AccessTokenClaims, 'sub'> = { sid: auth.sessionId };
  if (auth.isSuperAdmin) claims.sa = true;
  if (auth.scope) {
    claims.mid = auth.scope.membershipId;
    claims.oid = auth.scope.organizationId;
    claims.otype = auth.scope.organizationType;
    claims.role = auth.scope.role;
  }

  return jwt.sign(claims, env.JWT_ACCESS_SECRET, {
    algorithm: ALGORITHM,
    subject: String(auth.userId),
    issuer: ISSUER,
    audience: AUDIENCE,
    expiresIn: env.JWT_ACCESS_TTL_SECONDS,
  });
}

/** Returns the caller's identity, or null for any invalid, expired or tampered token. */
export function verifyAccessToken(token: string): AuthContext | null {
  try {
    const decoded = jwt.verify(token, env.JWT_ACCESS_SECRET, {
      algorithms: [ALGORITHM],
      issuer: ISSUER,
      audience: AUDIENCE,
    });
    if (typeof decoded === 'string') return null;

    const claims = decoded as unknown as AccessTokenClaims;
    const userId = Number(claims.sub);
    if (!Number.isInteger(userId) || userId <= 0 || typeof claims.sid !== 'string') return null;

    const hasScope =
      typeof claims.mid === 'number' &&
      typeof claims.oid === 'number' &&
      typeof claims.otype === 'string' &&
      typeof claims.role === 'string';

    return {
      userId,
      sessionId: claims.sid,
      isSuperAdmin: claims.sa === true,
      scope: hasScope
        ? {
            membershipId: claims.mid!,
            organizationId: claims.oid!,
            organizationType: claims.otype!,
            role: claims.role!,
          }
        : null,
    };
  } catch {
    return null;
  }
}

/** A refresh token is 384 random bits; only its hash is ever stored. */
export function generateRefreshToken(): { token: string; tokenHash: string } {
  const token = randomBytes(48).toString('base64url');
  return { token, tokenHash: hashToken(token) };
}

export function hashToken(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
