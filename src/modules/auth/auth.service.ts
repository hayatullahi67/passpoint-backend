import { randomUUID } from 'node:crypto';
import { env } from '../../config/env.js';
import {
  describeRole,
  ORGANIZATION_ADMIN_ROLES,
  ORGANIZATION_TYPES,
  type OrganizationTypeKey,
  type RoleKey,
} from '../../config/organizationTypes.js';
import { audit, type RequestContext } from '../../lib/audit.js';
import { features } from '../../lib/features.js';
import { notifyMembers, notifySuperAdmins } from '../../lib/notify.js';
import { AppError, badRequest, conflict, forbidden, notFound, unauthorized } from '../../lib/errors.js';
import { isUniqueViolation, prisma } from '../../lib/prisma.js';
import type { Prisma } from '../../generated/prisma/client.js';
import {
  normalizePhone,
  type ChangeEmailInput,
  type ChangePasswordInput,
  type LoginInput,
  type PersonalInput,
  type RegistrationInput,
  type ResetPasswordInput,
  type UpdateProfileInput,
} from './auth.schemas.js';
import {
  consumeCode,
  issueCode,
  sendEmailChangeCode,
  sendEmailChangedNotice,
  sendPasswordChangedNotice,
  sendPasswordResetEmail,
  sendVerificationEmail,
} from './emailCodes.js';
import { hashPassword, passwordNeedsRehash, passwordWeakness, verifyAgainstDummy, verifyPassword } from './password.js';
import { assertNotLocked, clearFailedAttempts, PASSWORD_CONFIRMATION, recordFailedAttempt } from './throttle.js';
import { generateRefreshToken, hashToken, signAccessToken, type AuthContext, type MembershipScope } from './tokens.js';

type Db = Prisma.TransactionClient;

export const membershipInclude = {
  organization: true,
  house: { include: { street: true } },
  schoolClass: true,
  requestedHouse: { include: { street: true } },
  requestedClass: true,
  assignedEvent: true,
} as const;
type MembershipWithOrganization = Prisma.MembershipGetPayload<{ include: typeof membershipInclude }>;

// One message for every sign-in failure, so it never reveals which part was wrong.
const INVALID_CREDENTIALS = () =>
  new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email/phone or password.');

// ---------------------------------------------------------------------------
// Views (what the app receives; never includes the password hash)
// ---------------------------------------------------------------------------

function userView(user: {
  id: number;
  fullName: string;
  email: string;
  phone: string | null;
  isSuperAdmin: boolean;
  mustChangePassword: boolean;
  emailVerifiedAt: Date | null;
  photoFile: string | null;
}) {
  return {
    id: user.id,
    fullName: user.fullName,
    email: user.email,
    phone: user.phone,
    isSuperAdmin: user.isSuperAdmin,
    /** True for an account an admin created: the app should ask for a new password. */
    mustChangePassword: user.mustChangePassword,
    /** False until the user has typed the code sent to their email. */
    emailVerified: user.emailVerifiedAt !== null,
    photoUrl: userPhotoUrl(user),
  };
}

/** Where the app fetches a user's picture from (with its token), or null. */
export function userPhotoUrl(user: { id: number; photoFile: string | null }): string | null {
  // The "v" part changes with the picture, so the app does not show an old one.
  return user.photoFile ? `/api/users/${user.id}/photo?v=${user.photoFile.slice(0, 8)}` : null;
}

/** True when this person still has to confirm their email before going further. */
export function needsEmailVerification(user: { emailVerifiedAt: Date | null }): boolean {
  return features.requireEmailVerification && user.emailVerifiedAt === null;
}

const EMAIL_NOT_VERIFIED = () =>
  forbidden('EMAIL_NOT_VERIFIED', 'Confirm your email address with the code we sent you first.');

function isPlanExpired(organization: { expiresAt: Date | null }): boolean {
  return organization.expiresAt !== null && organization.expiresAt <= new Date();
}

function canEnter(membership: MembershipWithOrganization): boolean {
  return (
    membership.status === 'active' &&
    membership.organization.status === 'active' &&
    !isPlanExpired(membership.organization)
  );
}

type OrganizationRow = MembershipWithOrganization['organization'];

/** An organisation as shown to its own members. Fields that do not apply to its type are null. */
export function organizationView(organization: OrganizationRow) {
  return {
    id: organization.id,
    type: organization.type,
    typeId: ORGANIZATION_TYPES[organization.type].id,
    name: organization.name,
    status: organization.status,
    expiresAt: organization.expiresAt,
    address: organization.address,
    city: organization.city,
    totalHouses: organization.totalHouses,
    schoolType: organization.schoolType,
    description: organization.description,
  };
}

export function membershipView(membership: MembershipWithOrganization) {
  const { organization, house, schoolClass, requestedHouse, requestedClass, assignedEvent } = membership;
  return {
    id: membership.id,
    role: membership.role,
    roleLabel: describeRole(organization.type, membership.role),
    status: membership.status,
    /** True when the user can open this account's dashboard right now. */
    canEnter: canEnter(membership),
    organization: organizationView(organization),
    /** Residents only: where they live. */
    house: house
      ? { id: house.id, number: house.number, street: { id: house.street.id, name: house.street.name } }
      : null,
    /** Teachers only: the class they are assigned to. */
    class: schoolClass ? { id: schoolClass.id, name: schoolClass.name } : null,
    /** Event security only: the event they are working. */
    event: assignedEvent
      ? {
          id: assignedEvent.id,
          title: assignedEvent.title,
          startsAt: assignedEvent.startsAt,
          venue: assignedEvent.venue,
          status: assignedEvent.status,
        }
      : null,
    /** Teachers and security officers: allowed to enrol face templates in person. Admins always can. */
    canEnrolBiometrics: membership.canEnrolBiometrics,
    /** A move the member asked for that their admin has not decided yet. */
    pendingChange:
      requestedHouse || requestedClass
        ? {
            requestedAt: membership.changeRequestedAt,
            house: requestedHouse
              ? {
                  id: requestedHouse.id,
                  number: requestedHouse.number,
                  street: { id: requestedHouse.street.id, name: requestedHouse.street.name },
                }
              : null,
            class: requestedClass ? { id: requestedClass.id, name: requestedClass.name } : null,
          }
        : null,
  };
}

function scopeOf(membership: MembershipWithOrganization): MembershipScope {
  return {
    membershipId: membership.id,
    organizationId: membership.organizationId,
    organizationType: membership.organization.type,
    role: membership.role,
  };
}

function listMemberships(db: Db, userId: number) {
  return db.membership.findMany({
    where: { userId },
    include: membershipInclude,
    orderBy: { createdAt: 'asc' },
  });
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

async function issueTokens(
  db: Db,
  user: { id: number; isSuperAdmin: boolean },
  scope: MembershipScope | null,
  context: RequestContext,
  sessionId: string = randomUUID(),
) {
  const { token, tokenHash } = generateRefreshToken();
  await db.refreshToken.create({
    data: {
      userId: user.id,
      familyId: sessionId,
      tokenHash,
      membershipId: scope?.membershipId ?? null,
      expiresAt: new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000),
      ip: context.ip,
      userAgent: context.userAgent,
    },
  });

  const auth: AuthContext = { userId: user.id, sessionId, isSuperAdmin: user.isSuperAdmin, scope };
  return {
    tokenType: 'Bearer' as const,
    accessToken: signAccessToken(auth),
    expiresIn: env.JWT_ACCESS_TTL_SECONDS,
    refreshToken: token,
  };
}

function authResponse(
  user: Parameters<typeof userView>[0],
  memberships: MembershipWithOrganization[],
  tokens: Awaited<ReturnType<typeof issueTokens>>,
  active: MembershipWithOrganization | null,
) {
  return {
    user: userView(user),
    memberships: memberships.map(membershipView),
    /** The account this session is acting as, or null until one is chosen. */
    activeMembership: active ? membershipView(active) : null,
    ...tokens,
  };
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

/** Admin roles: register a brand-new organisation and make the user its (pending) admin. */
async function createOrganization(
  db: Db,
  userId: number,
  role: RoleKey,
  organization: Omit<Prisma.OrganizationUncheckedCreateInput, 'createdById'>,
): Promise<MembershipWithOrganization> {
  const created = await db.organization.create({ data: { ...organization, createdById: userId } });
  return db.membership.create({
    data: { userId, organizationId: created.id, role },
    include: membershipInclude,
  });
}

/**
 * The organisation a member is trying to join. "Does not exist", "wrong type"
 * and "not active yet" get the same answer, so sign-up cannot be used to
 * probe for organisations that are not public.
 */
async function openOrganization(db: Db, organizationId: number, type: OrganizationTypeKey) {
  const organization = await db.organization.findUnique({ where: { id: organizationId } });
  if (!organization || organization.type !== type || organization.status !== 'active' || isPlanExpired(organization)) {
    const label = ORGANIZATION_TYPES[type].label.toLowerCase();
    throw notFound('ORGANIZATION_NOT_FOUND', `That ${label} was not found or is not open for registration.`);
  }
  return organization;
}

/** Member roles: join an existing organisation, pending approval by its admin. */
async function joinOrganization(
  db: Db,
  userId: number,
  organizationId: number,
  role: RoleKey,
  placement: { houseId?: number; classId?: number; eventId?: number } = {},
): Promise<MembershipWithOrganization> {
  const data = {
    houseId: placement.houseId ?? null,
    classId: placement.classId ?? null,
    eventId: placement.eventId ?? null,
  };

  const existing = await db.membership.findUnique({
    where: { userId_organizationId_role: { userId, organizationId, role } },
  });
  if (existing) {
    if (existing.status === 'rejected') {
      // A rejected applicant may apply again; it goes back to the admin for review.
      return db.membership.update({
        where: { id: existing.id },
        data: { ...data, status: 'pending', reviewedById: null, reviewedAt: null },
        include: membershipInclude,
      });
    }
    if (existing.status === 'suspended') {
      throw forbidden('MEMBERSHIP_SUSPENDED', 'Your access to this organisation has been suspended.');
    }
    throw conflict('ALREADY_REGISTERED', 'You are already registered for this role in this organisation.');
  }

  return db.membership.create({
    data: { userId, organizationId, role, ...data },
    include: membershipInclude,
  });
}

/**
 * Attaches a user to an organisation in a role. Everything the user picked
 * (estate, street, house, school, class, event) is checked against the
 * database, and each piece must belong to the one above it.
 */
export async function createRegistration(
  db: Db,
  userId: number,
  input: RegistrationInput,
): Promise<MembershipWithOrganization> {
  switch (input.role) {
    case 'estate_admin':
      return createOrganization(db, userId, input.role, {
        type: 'estate',
        name: input.estateName,
        address: input.address,
        city: input.city,
        totalHouses: input.totalHouses,
      });

    case 'school_admin':
      return createOrganization(db, userId, input.role, {
        type: 'school',
        name: input.schoolName,
        schoolType: input.schoolType,
        address: input.location,
      });

    case 'event_organizer':
      return createOrganization(db, userId, input.role, {
        type: 'event',
        name: input.organizerName,
        description: input.description,
      });

    case 'resident': {
      const estate = await openOrganization(db, input.estateId, 'estate');
      // One query proves all three links: the house is on that street, in that estate.
      const house = await db.house.findFirst({
        where: { id: input.houseId, streetId: input.streetId, organizationId: estate.id },
      });
      if (!house) {
        throw badRequest('HOUSE_NOT_IN_ESTATE', 'That street or house does not belong to the selected estate.');
      }
      return joinOrganization(db, userId, estate.id, input.role, { houseId: house.id });
    }

    case 'estate_security': {
      const estate = await openOrganization(db, input.estateId, 'estate');
      return joinOrganization(db, userId, estate.id, input.role);
    }

    case 'teacher': {
      const school = await openOrganization(db, input.schoolId, 'school');
      const schoolClass = await db.schoolClass.findFirst({
        where: { id: input.classId, organizationId: school.id },
      });
      if (!schoolClass) {
        throw badRequest('CLASS_NOT_IN_SCHOOL', 'That class does not belong to the selected school.');
      }
      return joinOrganization(db, userId, school.id, input.role, { classId: schoolClass.id });
    }

    case 'parent':
    case 'school_security': {
      const school = await openOrganization(db, input.schoolId, 'school');
      return joinOrganization(db, userId, school.id, input.role);
    }

    case 'event_security': {
      // Security registers for one specific event; its organiser is who they join.
      const event = await db.event.findFirst({
        where: { id: input.eventId, status: 'active', organization: { type: 'event', status: 'active' } },
        select: { id: true, organizationId: true },
      });
      if (!event) {
        throw notFound('EVENT_NOT_FOUND', 'That event was not found or is not open for registration.');
      }
      return joinOrganization(db, userId, event.organizationId, input.role, { eventId: event.id });
    }
  }
}

/**
 * Sign-up. A new email creates the person; an email that already exists must
 * supply that account's password, and the new registration is added to it.
 */
export async function register(personal: PersonalInput, registration: RegistrationInput, context: RequestContext) {
  const { fullName, email, phone, password } = personal;

  let user = await prisma.user.findUnique({ where: { email } });
  let passwordHash: string | null = null;

  if (user) {
    await assertNotLocked(email, context.ip);
    if (!(await verifyPassword(user.passwordHash, password))) {
      const locked = await recordFailedAttempt(email, context.ip);
      void audit('register.existing_account_wrong_password', context, { userId: user.id, metadata: { locked } });
      throw conflict(
        'ACCOUNT_EXISTS',
        'An account with this email already exists. Enter that account\'s password to add this registration to it, or sign in.',
      );
    }
    if (user.status !== 'active') {
      throw forbidden('ACCOUNT_SUSPENDED', 'This account has been suspended. Contact support.');
    }
    await clearFailedAttempts(email, context.ip);
  } else {
    const weakness = passwordWeakness(password, { email, fullName });
    if (weakness) throw badRequest('WEAK_PASSWORD', weakness);

    if (phone && (await prisma.user.findUnique({ where: { phone } }))) {
      throw conflict('PHONE_IN_USE', 'This phone number is already linked to another account.');
    }
    passwordHash = await hashPassword(password);
  }

  const existingUserId = user?.id ?? null;

  try {
    // All-or-nothing: no user without a registration, no organisation without its admin.
    const result = await prisma.$transaction(async (tx) => {
      const account =
        user ??
        (await tx.user.create({
          data: {
            fullName,
            email,
            phone: phone ?? null,
            passwordHash: passwordHash!,
            // With verification switched off, an address is accepted as given.
            emailVerifiedAt: features.requireEmailVerification ? null : new Date(),
          },
        }));
      const membership = await createRegistration(tx, account.id, registration);
      const memberships = await listMemberships(tx, account.id);
      const tokens = await issueTokens(tx, account, null, context);
      return { account, membership, memberships, tokens };
    });

    void audit(existingUserId ? 'register.membership_added' : 'register.account_created', context, {
      userId: result.account.id,
      metadata: { membershipId: result.membership.id, role: result.membership.role },
    });

    const mustVerify = needsEmailVerification(result.account);
    if (mustVerify) await sendVerificationCode(result.account).catch(() => undefined);
    // With the email still to confirm, the approver is only told once it is.
    else await announceRegistration(result.membership, result.account.fullName);

    return {
      ...authResponse(result.account, result.memberships, result.tokens, null),
      registration: membershipView(result.membership),
      /** True when the app should now ask for the code sent to the user's email. */
      emailVerificationRequired: mustVerify,
    };
  } catch (error) {
    // Two sign-ups racing for the same email or phone: the database decides.
    if (isUniqueViolation(error)) {
      throw conflict('ACCOUNT_EXISTS', 'An account with this email or phone number already exists.');
    }
    throw error;
  }
}

/** Adds another organisation/role to the signed-in user. */
export async function addRegistration(auth: AuthContext, input: RegistrationInput, context: RequestContext) {
  const membership = await prisma.$transaction((tx) => createRegistration(tx, auth.userId, input));
  void audit('register.membership_added', context, {
    userId: auth.userId,
    metadata: { membershipId: membership.id, role: membership.role },
  });
  return { registration: membershipView(membership) };
}

// ---------------------------------------------------------------------------
// Sign-in
// ---------------------------------------------------------------------------

function parseIdentifier(raw: string): { email: string } | { phone: string } {
  return raw.includes('@') ? { email: raw.toLowerCase() } : { phone: normalizePhone(raw) };
}

export async function login(input: LoginInput, context: RequestContext) {
  const where = parseIdentifier(input.identifier);
  const identifier = 'email' in where ? where.email : where.phone;

  await assertNotLocked(identifier, context.ip);

  const user = await prisma.user.findUnique({ where });
  let passwordOk = false;
  if (user) {
    passwordOk = await verifyPassword(user.passwordHash, input.password);
  } else {
    await verifyAgainstDummy(input.password);
  }

  if (!user || !passwordOk) {
    const locked = await recordFailedAttempt(identifier, context.ip);
    void audit(locked ? 'login.locked' : 'login.failed', context, { userId: user?.id ?? null });
    throw INVALID_CREDENTIALS();
  }

  // Only said after the password is proven, so it cannot be used to probe accounts.
  if (user.status !== 'active') {
    throw forbidden('ACCOUNT_SUSPENDED', 'This account has been suspended. Contact support.');
  }

  await clearFailedAttempts(identifier, context.ip);

  const rehash = passwordNeedsRehash(user.passwordHash) ? await hashPassword(input.password) : null;
  await prisma.user.update({
    where: { id: user.id },
    data: { lastLoginAt: new Date(), ...(rehash ? { passwordHash: rehash } : {}) },
  });

  const memberships = await listMemberships(prisma, user.id);
  // With a single usable account there is nothing to choose, so enter it directly.
  const only = memberships.length === 1 ? memberships[0]! : null;
  const active = only && canEnter(only) && !user.isSuperAdmin && !needsEmailVerification(user) ? only : null;

  const tokens = await issueTokens(prisma, user, active ? scopeOf(active) : null, context);
  void audit('login.success', context, { userId: user.id });

  return authResponse(user, memberships, tokens, active);
}

/** Step two of sign-in, and account switching: act as one of the user's memberships. */
export async function selectMembership(auth: AuthContext, membershipId: number, context: RequestContext) {
  const membership = await prisma.membership.findUnique({ where: { id: membershipId }, include: membershipInclude });
  // Someone else's membership looks exactly like one that does not exist.
  if (!membership || membership.userId !== auth.userId) {
    throw notFound('MEMBERSHIP_NOT_FOUND', 'That account was not found.');
  }
  if (membership.status !== 'active') {
    throw forbidden('MEMBERSHIP_NOT_ACTIVE', `This registration is ${membership.status}.`, { status: membership.status });
  }
  if (membership.organization.status !== 'active') {
    throw forbidden('ORGANIZATION_NOT_ACTIVE', `${membership.organization.name} is ${membership.organization.status}.`, {
      status: membership.organization.status,
    });
  }
  if (isPlanExpired(membership.organization)) {
    throw forbidden('PLAN_EXPIRED', `${membership.organization.name}'s plan has expired. Contact Hentory Support to renew.`);
  }

  const user = await prisma.user.findUnique({ where: { id: auth.userId } });
  if (!user || user.status !== 'active') throw unauthorized();
  if (needsEmailVerification(user)) throw EMAIL_NOT_VERIFIED();

  const tokens = await prisma.$transaction(async (tx) => {
    // The session must still be alive (not signed out) to be re-scoped.
    const revoked = await tx.refreshToken.updateMany({
      where: { familyId: auth.sessionId, userId: auth.userId, revokedAt: null, expiresAt: { gt: new Date() } },
      data: { revokedAt: new Date() },
    });
    if (revoked.count === 0) throw unauthorized('SESSION_EXPIRED', 'Your session has ended. Sign in again.');
    return issueTokens(tx, user, scopeOf(membership), context, auth.sessionId);
  });

  void audit('session.membership_selected', context, { userId: user.id, metadata: { membershipId } });
  const memberships = await listMemberships(prisma, user.id);
  return authResponse(user, memberships, tokens, membership);
}

// ---------------------------------------------------------------------------
// Refresh and sign-out
// ---------------------------------------------------------------------------

const INVALID_REFRESH = () => unauthorized('INVALID_REFRESH_TOKEN', 'Your session has ended. Sign in again.');

/**
 * Exchanges a refresh token for a new pair. Each token works once; presenting
 * a used one means it was copied, so the whole session is revoked.
 */
export async function refreshSession(refreshToken: string, context: RequestContext) {
  const stored = await prisma.refreshToken.findUnique({
    where: { tokenHash: hashToken(refreshToken) },
    include: { user: true, membership: { include: membershipInclude } },
  });
  if (!stored) throw INVALID_REFRESH();

  if (stored.revokedAt) {
    await prisma.refreshToken.updateMany({
      where: { familyId: stored.familyId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    void audit('session.refresh_token_reuse', context, { userId: stored.userId, metadata: { sessionId: stored.familyId } });
    throw INVALID_REFRESH();
  }

  if (stored.expiresAt <= new Date() || stored.user.status !== 'active') throw INVALID_REFRESH();

  // If the account in use was suspended meanwhile, fall back to "no account chosen".
  const active = stored.membership && canEnter(stored.membership) ? stored.membership : null;

  const tokens = await prisma.$transaction(async (tx) => {
    // Conditional update: of two simultaneous refreshes, only one can win.
    const claimed = await tx.refreshToken.updateMany({
      where: { id: stored.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (claimed.count !== 1) throw INVALID_REFRESH();
    return issueTokens(tx, stored.user, active ? scopeOf(active) : null, context, stored.familyId);
  });

  const memberships = await listMemberships(prisma, stored.userId);
  return authResponse(stored.user, memberships, tokens, active);
}

/** Ends the session the refresh token belongs to. Always succeeds, even for an unknown token. */
export async function logout(refreshToken: string, context: RequestContext): Promise<void> {
  const stored = await prisma.refreshToken.findUnique({ where: { tokenHash: hashToken(refreshToken) } });
  if (!stored) return;
  await prisma.refreshToken.updateMany({
    where: { familyId: stored.familyId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  void audit('logout', context, { userId: stored.userId });
}

/** Signs the user out everywhere. */
export async function logoutAll(auth: AuthContext, context: RequestContext): Promise<void> {
  await prisma.refreshToken.updateMany({
    where: { userId: auth.userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  void audit('logout.all', context, { userId: auth.userId });
}

export async function getProfile(auth: AuthContext) {
  const user = await prisma.user.findUnique({ where: { id: auth.userId } });
  if (!user || user.status !== 'active') throw unauthorized();
  const memberships = await listMemberships(prisma, user.id);
  const active = memberships.find((m) => m.id === auth.scope?.membershipId) ?? null;
  return {
    user: { ...userView(user), memberSince: user.createdAt, lastLoginAt: user.lastLoginAt },
    memberships: memberships.map(membershipView),
    activeMembership: active ? membershipView(active) : null,
  };
}

// ---------------------------------------------------------------------------
// Profile changes
// ---------------------------------------------------------------------------

const ORGANIZATION_FIELDS = [
  'estateName',
  'address',
  'city',
  'totalHouses',
  'schoolName',
  'schoolType',
  'location',
  'organizerName',
  'description',
] as const;

/**
 * Edit profile. Name and phone apply to the person. Everything else applies
 * to the account they are signed in to, and depends on its role:
 *
 * - an admin edits their estate, school or event (takes effect at once);
 * - a resident asks to move house, a teacher asks to change class (their
 *   admin must approve, and the current one stays in force until then).
 *
 * The body has already been limited to the fields that role may send.
 */
export async function updateProfile(auth: AuthContext, input: UpdateProfileInput, context: RequestContext) {
  const user = await prisma.user.findUnique({ where: { id: auth.userId } });
  if (!user || user.status !== 'active') throw unauthorized();

  const organizationChanges = ORGANIZATION_FIELDS.filter((field) => input[field] !== undefined);
  const wantsMove = input.houseId !== undefined || input.classId !== undefined;
  const messages: string[] = [];
  const auditTrail: Record<string, unknown> = {};

  try {
    await prisma.$transaction(async (tx) => {
      if (input.fullName !== undefined || input.phone !== undefined) {
        await tx.user.update({
          where: { id: user.id },
          data: {
            ...(input.fullName !== undefined ? { fullName: input.fullName } : {}),
            ...(input.phone !== undefined ? { phone: input.phone } : {}),
          },
        });
      }

      if (organizationChanges.length === 0 && !wantsMove) return;

      // Role details belong to the account in use, re-read here so a
      // suspended member or organisation cannot keep editing.
      const scope = auth.scope;
      const membership = scope
        ? await tx.membership.findUnique({ where: { id: scope.membershipId }, include: { organization: true } })
        : null;
      if (
        !scope ||
        !membership ||
        membership.userId !== user.id ||
        membership.role !== scope.role ||
        membership.status !== 'active' ||
        membership.organization.status !== 'active'
      ) {
        throw forbidden('ACCOUNT_NOT_ACTIVE', 'This account is no longer active.');
      }
      const organization = membership.organization;

      if (organizationChanges.length > 0) {
        await tx.organization.update({
          where: { id: organization.id },
          data: {
            name: input.estateName ?? input.schoolName ?? input.organizerName,
            address: input.address ?? input.location,
            city: input.city,
            totalHouses: input.totalHouses,
            schoolType: input.schoolType,
            description: input.description,
          },
        });
        const newName = input.estateName ?? input.schoolName ?? input.organizerName;
        auditTrail['organizationId'] = organization.id;
        auditTrail['organizationFields'] = organizationChanges;
        if (newName !== undefined && newName !== organization.name) {
          // Kept so a rename can always be traced back.
          auditTrail['renamed'] = { from: organization.name, to: newName };
        }
      }

      if (input.houseId !== undefined) {
        // One query proves the house is on that street, in the resident's own estate.
        const house = await tx.house.findFirst({
          where: { id: input.houseId, streetId: input.streetId, organizationId: organization.id },
        });
        if (!house) {
          throw badRequest('HOUSE_NOT_IN_ESTATE', 'That street or house does not belong to your estate.');
        }
        const isCurrent = house.id === membership.houseId;
        await tx.membership.update({
          where: { id: membership.id },
          data: { requestedHouseId: isCurrent ? null : house.id, changeRequestedAt: isCurrent ? null : new Date() },
        });
        if (!isCurrent) {
          messages.push('Your house change was sent to your estate admin for approval.');
          auditTrail['requestedHouseId'] = house.id;
        }
      }

      if (input.classId !== undefined) {
        const schoolClass = await tx.schoolClass.findFirst({
          where: { id: input.classId, organizationId: organization.id },
        });
        if (!schoolClass) {
          throw badRequest('CLASS_NOT_IN_SCHOOL', 'That class does not belong to your school.');
        }
        const isCurrent = schoolClass.id === membership.classId;
        await tx.membership.update({
          where: { id: membership.id },
          data: { requestedClassId: isCurrent ? null : schoolClass.id, changeRequestedAt: isCurrent ? null : new Date() },
        });
        if (!isCurrent) {
          messages.push('Your class change was sent to your school admin for approval.');
          auditTrail['requestedClassId'] = schoolClass.id;
        }
      }
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw conflict('PHONE_IN_USE', 'This phone number is already linked to another account.');
    }
    throw error;
  }

  if (auth.scope && (auditTrail['requestedHouseId'] !== undefined || auditTrail['requestedClassId'] !== undefined)) {
    await notifyMembers(auth.scope.organizationId, ORGANIZATION_ADMIN_ROLES, {
      type: 'change_request.pending',
      title: 'A change is awaiting your approval',
      body: `${user.fullName} asked to change their ${auditTrail['requestedHouseId'] !== undefined ? 'house' : 'class'}.`,
      data: { membershipId: auth.scope.membershipId },
    });
  }
  void audit('account.profile_updated', context, {
    userId: user.id,
    metadata: { fields: Object.keys(input), ...auditTrail },
  });
  return { message: messages.join(' ') || 'Your profile has been updated.', ...(await getProfile(auth)) };
}

/**
 * Sensitive changes need the current password again, so a borrowed phone or a
 * stolen token is not enough to take the account over. Wrong guesses count
 * towards the same lockout as sign-in.
 */
async function confirmCurrentPassword(userId: number, currentPassword: string) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user || user.status !== 'active') throw unauthorized();

  await assertNotLocked(user.email, PASSWORD_CONFIRMATION);
  if (!(await verifyPassword(user.passwordHash, currentPassword))) {
    await recordFailedAttempt(user.email, PASSWORD_CONFIRMATION);
    throw badRequest('INCORRECT_PASSWORD', 'Your current password is incorrect.');
  }
  await clearFailedAttempts(user.email, PASSWORD_CONFIRMATION);
  return user;
}

/** Signs the user out of every device except the one making this request. */
async function revokeOtherSessions(userId: number, currentSessionId: string): Promise<number> {
  const { count } = await prisma.refreshToken.updateMany({
    where: { userId, revokedAt: null, familyId: { not: currentSessionId } },
    data: { revokedAt: new Date() },
  });
  return count;
}

export async function changePassword(auth: AuthContext, input: ChangePasswordInput, context: RequestContext) {
  const user = await confirmCurrentPassword(auth.userId, input.currentPassword);

  const weakness = passwordWeakness(input.newPassword, { email: user.email, fullName: user.fullName });
  if (weakness) throw badRequest('WEAK_PASSWORD', weakness);
  if (input.newPassword === input.currentPassword) {
    throw badRequest('SAME_PASSWORD', 'Your new password must be different from the current one.');
  }

  await prisma.user.update({
    where: { id: user.id },
    data: { passwordHash: await hashPassword(input.newPassword), mustChangePassword: false },
  });
  // Anyone else who was signed in with the old password is signed out.
  const otherSessionsEnded = await revokeOtherSessions(user.id, auth.sessionId);

  void sendPasswordChangedNotice(user.email, user.fullName);
  void audit('account.password_changed', context, { userId: user.id, metadata: { otherSessionsEnded } });
  return { message: 'Your password has been changed.', otherSessionsEnded };
}

/** Applies a new sign-in email. The user's organisations and roles are untouched. */
async function applyEmailChange(auth: AuthContext, user: { id: number; email: string; fullName: string }, newEmail: string, context: RequestContext) {
  try {
    await prisma.user.update({ where: { id: user.id }, data: { email: newEmail, emailVerifiedAt: new Date() } });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw conflict('EMAIL_IN_USE', 'That email address is already used by another account.');
    }
    throw error;
  }
  const otherSessionsEnded = await revokeOtherSessions(user.id, auth.sessionId);

  // The owner of the old address hears about it, in case it was not them.
  void sendEmailChangedNotice(user.email, user.fullName, newEmail);
  // The old address is kept in the audit trail in case the change is disputed.
  void audit('account.email_changed', context, {
    userId: user.id,
    metadata: { from: user.email, to: newEmail, otherSessionsEnded },
  });
  return { message: 'Your email address has been changed.', otherSessionsEnded, ...(await getProfile(auth)) };
}

/**
 * Starts changing the sign-in email. With email verification on, nothing
 * changes yet: a code goes to the NEW address and the change is completed by
 * confirmEmailChange, which proves the user really owns it.
 */
export async function changeEmail(auth: AuthContext, input: ChangeEmailInput, context: RequestContext) {
  const user = await confirmCurrentPassword(auth.userId, input.currentPassword);

  if (input.newEmail === user.email) {
    throw badRequest('SAME_EMAIL', 'That is already your email address.');
  }
  if (await prisma.user.findUnique({ where: { email: input.newEmail }, select: { id: true } })) {
    throw conflict('EMAIL_IN_USE', 'That email address is already used by another account.');
  }

  if (!features.requireEmailVerification) return applyEmailChange(auth, user, input.newEmail, context);

  const code = await issueCode(user.id, 'change_email', input.newEmail);
  await sendEmailChangeCode(input.newEmail, user.fullName, code);
  void audit('account.email_change_requested', context, { userId: user.id, metadata: { to: input.newEmail } });
  return {
    message: `We sent a code to ${input.newEmail}. Enter it to finish changing your email.`,
    pendingEmail: input.newEmail,
    confirmationRequired: true,
  };
}

/** Finishes an email change with the code sent to the new address. */
export async function confirmEmailChange(auth: AuthContext, code: string, context: RequestContext) {
  const user = await prisma.user.findUnique({ where: { id: auth.userId } });
  if (!user || user.status !== 'active') throw unauthorized();

  const record = await consumeCode(user.id, 'change_email', code);
  if (!record.newEmail) throw badRequest('INVALID_OR_EXPIRED_CODE', 'That code is incorrect or has expired. Request a new one.');
  return applyEmailChange(auth, user, record.newEmail, context);
}

// ---------------------------------------------------------------------------
// Email verification
// ---------------------------------------------------------------------------

async function sendVerificationCode(user: { id: number; email: string; fullName: string }): Promise<void> {
  const code = await issueCode(user.id, 'verify_email');
  await sendVerificationEmail(user.email, user.fullName, code);
}

/** Sends the sign-up code again. */
export async function resendVerification(auth: AuthContext) {
  const user = await prisma.user.findUnique({ where: { id: auth.userId } });
  if (!user || user.status !== 'active') throw unauthorized();
  if (user.emailVerifiedAt) throw conflict('EMAIL_ALREADY_VERIFIED', 'Your email address is already confirmed.');

  await sendVerificationCode(user);
  return { message: `We sent a new code to ${user.email}.` };
}

/** Confirms the user owns their email, with the code sent at sign-up. */
export async function verifyEmail(auth: AuthContext, code: string, context: RequestContext) {
  const user = await prisma.user.findUnique({ where: { id: auth.userId } });
  if (!user || user.status !== 'active') throw unauthorized();
  if (user.emailVerifiedAt) throw conflict('EMAIL_ALREADY_VERIFIED', 'Your email address is already confirmed.');

  await consumeCode(user.id, 'verify_email', code);
  await prisma.user.update({ where: { id: user.id }, data: { emailVerifiedAt: new Date() } });

  // Now that the address is confirmed, the registrations can go to whoever approves them.
  const waiting = (await listMemberships(prisma, user.id)).filter((membership) => membership.status === 'pending');
  for (const membership of waiting) await announceRegistration(membership, user.fullName);

  void audit('account.email_verified', context, { userId: user.id });
  return { message: 'Your email address is confirmed.', ...(await getProfile(auth)) };
}

// ---------------------------------------------------------------------------
// Forgot password
// ---------------------------------------------------------------------------

const RESET_REQUESTED = { message: 'If that email has a Hentory account, we have sent it a code to reset the password.' };

/**
 * Step one: ask for a reset code. The answer is the same whether or not the
 * email has an account, so this cannot be used to find out who is registered.
 */
export async function forgotPassword(email: string, context: RequestContext) {
  const user = await prisma.user.findUnique({ where: { email } });
  if (user && user.status === 'active') {
    try {
      const code = await issueCode(user.id, 'reset_password');
      await sendPasswordResetEmail(user.email, user.fullName, code);
      void audit('account.password_reset_requested', context, { userId: user.id });
    } catch (error) {
      // Asked too often: stay silent, the earlier code is still on its way.
      if (!(error instanceof AppError)) throw error;
    }
  }
  return RESET_REQUESTED;
}

/** Step two: set a new password with the emailed code. */
export async function resetPassword(input: ResetPasswordInput, context: RequestContext) {
  const invalid = () => badRequest('INVALID_OR_EXPIRED_CODE', 'That code is incorrect or has expired. Request a new one.');
  const user = await prisma.user.findUnique({ where: { email: input.email } });
  // An unknown email fails exactly like a wrong code.
  if (!user || user.status !== 'active') throw invalid();

  const weakness = passwordWeakness(input.newPassword, { email: user.email, fullName: user.fullName });
  if (weakness) throw badRequest('WEAK_PASSWORD', weakness);

  await consumeCode(user.id, 'reset_password', input.code);

  const passwordHash = await hashPassword(input.newPassword);
  await prisma.$transaction([
    prisma.user.update({
      where: { id: user.id },
      // Receiving the code at this address also proves the user owns it.
      data: { passwordHash, mustChangePassword: false, emailVerifiedAt: user.emailVerifiedAt ?? new Date() },
    }),
    // Whoever knew the old password is signed out everywhere.
    prisma.refreshToken.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } }),
  ]);
  await clearFailedAttempts(user.email);
  if (user.phone) await clearFailedAttempts(user.phone);

  void sendPasswordChangedNotice(user.email, user.fullName);
  void audit('account.password_reset', context, { userId: user.id });
  return { message: 'Your password has been reset. Sign in with the new one.' };
}

// ---------------------------------------------------------------------------
// Profile photos
// ---------------------------------------------------------------------------

/** Sets (or with null, removes) the user's own picture. Returns the previous file so it can be deleted. */
export async function setProfilePhoto(auth: AuthContext, fileName: string | null, context: RequestContext) {
  const user = await prisma.user.findUnique({ where: { id: auth.userId } });
  if (!user || user.status !== 'active') throw unauthorized();

  await prisma.user.update({ where: { id: user.id }, data: { photoFile: fileName } });
  void audit(fileName ? 'account.photo_set' : 'account.photo_removed', context, { userId: user.id });
  return { previous: user.photoFile, ...(await getProfile(auth)) };
}

/**
 * The stored picture of a user, if the caller may see it: their own, anyone's
 * for a super admin, or someone who belongs to an organisation they are also
 * an active member of. Everyone else gets "not found".
 */
export async function profilePhotoFile(auth: AuthContext, userId: number): Promise<string | null> {
  const target = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, photoFile: true } });
  if (!target) return null;
  if (target.id === auth.userId || auth.isSuperAdmin) return target.photoFile;

  const shared = await prisma.membership.findFirst({
    where: {
      userId: target.id,
      organization: { memberships: { some: { userId: auth.userId, status: 'active' } } },
    },
    select: { id: true },
  });
  return shared ? target.photoFile : null;
}

// ---------------------------------------------------------------------------
// Telling the approver about a new registration
// ---------------------------------------------------------------------------

/**
 * A new organisation goes to the super admins; a new member goes to that
 * organisation's admins. Only called for registrations still waiting.
 */
async function announceRegistration(membership: MembershipWithOrganization, fullName: string): Promise<void> {
  if (membership.status !== 'pending') return;
  const organization = membership.organization;
  const roleLabel = describeRole(organization.type, membership.role);

  if (ORGANIZATION_ADMIN_ROLES.includes(membership.role)) {
    if (organization.status !== 'pending') return;
    await notifySuperAdmins({
      type: 'organization.pending',
      title: 'New organisation awaiting activation',
      body: `${fullName} registered ${organization.name} (${ORGANIZATION_TYPES[organization.type].label}).`,
      organizationId: organization.id,
    });
    return;
  }

  await notifyMembers(organization.id, ORGANIZATION_ADMIN_ROLES, {
    type: 'membership.pending',
    title: 'New registration awaiting approval',
    body: `${fullName} registered as ${roleLabel} at ${organization.name}.`,
    data: { membershipId: membership.id },
  });
}
