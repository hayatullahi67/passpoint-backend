import { z } from 'zod';
import {
  getRoleDefinition,
  ORGANIZATION_TYPE_KEYS,
  ORGANIZATION_TYPES,
  ROLE_KEYS,
  type RoleKey,
} from '../../config/organizationTypes.js';
import { badRequest } from '../../lib/errors.js';
import { validationError } from '../../middleware/validate.js';
import { PASSWORD_MAX_LENGTH } from './password.js';

// ---------------------------------------------------------------------------
// Personal details (the same for every sign-up)
// ---------------------------------------------------------------------------

export const emailSchema = z
  .string('Email address is required.')
  .trim()
  .toLowerCase()
  .pipe(z.email('Enter a valid email address.').max(254));

/** Strips spacing and punctuation, leaving an optional + and 7 to 15 digits. */
export function normalizePhone(value: string): string {
  return value.replace(/[\s\-().]/g, '');
}

export const phoneSchema = z
  .string()
  .transform(normalizePhone)
  .pipe(z.string().regex(/^\+?[0-9]{7,15}$/, 'Enter a valid phone number.'));

// Length is bounded here so nobody can make the server hash megabytes.
// Strength rules are applied in the service, where the user's details are known.
const passwordSchema = z.string('Password is required.').min(1, 'Password is required.').max(PASSWORD_MAX_LENGTH);

const personalSchema = z.strictObject({
  fullName: z.string('Full name is required.').trim().min(2, 'Enter your full name.').max(120),
  email: emailSchema,
  phone: phoneSchema.optional(),
  password: passwordSchema,
});

// ---------------------------------------------------------------------------
// Role-specific details (exactly the fields each role's form collects)
// ---------------------------------------------------------------------------

const text = (label: string, max: number) =>
  z.string(`${label} is required.`).trim().min(2, `${label} is required.`).max(max);

/** The id of something the user picked from a list the API served. */
const pickedId = (label: string) =>
  z.number(`Select ${label}.`).int(`Select ${label}.`).positive(`Select ${label}.`);

const organizationType = z.enum(ORGANIZATION_TYPE_KEYS);

export const SCHOOL_TYPES = ['nursery', 'primary', 'secondary', 'other'] as const;

/**
 * One strict shape per role. Admin roles describe the organisation they are
 * registering; every other role points at things that already exist.
 */
export const registrationSchema = z.discriminatedUnion('role', [
  // --- Estate ---
  z.strictObject({
    organizationType,
    role: z.literal('estate_admin'),
    estateName: text('Estate name', 150),
    address: text('Estate address', 255),
    city: text('City or state', 100),
    totalHouses: z
      .number('Total number of houses is required.')
      .int('Total number of houses must be a whole number.')
      .min(1, 'Total number of houses must be at least 1.')
      .max(100_000),
  }),
  z.strictObject({
    organizationType,
    role: z.literal('resident'),
    estateId: pickedId('your estate'),
    streetId: pickedId('your street'),
    houseId: pickedId('your house'),
  }),
  z.strictObject({
    organizationType,
    role: z.literal('estate_security'),
    estateId: pickedId('the estate'),
  }),

  // --- School ---
  z.strictObject({
    organizationType,
    role: z.literal('school_admin'),
    schoolName: text('School name', 150),
    schoolType: z.enum(SCHOOL_TYPES, 'Select the school type.'),
    location: text('School location', 255),
  }),
  z.strictObject({
    organizationType,
    role: z.literal('teacher'),
    schoolId: pickedId('your school'),
    classId: pickedId('your class'),
  }),
  z.strictObject({
    organizationType,
    role: z.literal('parent'),
    schoolId: pickedId('the school'),
  }),
  z.strictObject({
    organizationType,
    role: z.literal('school_security'),
    schoolId: pickedId('the school'),
  }),

  // --- Event ---
  z.strictObject({
    organizationType,
    role: z.literal('event_organizer'),
    organizerName: text('Organizer name', 150),
    description: text('Description', 1000),
  }),
  z.strictObject({
    organizationType,
    role: z.literal('event_security'),
    eventId: pickedId('the event'),
  }),
]);

export type RegistrationInput = z.infer<typeof registrationSchema>;
export type PersonalInput = z.infer<typeof personalSchema>;

const typeAndRoleSchema = z.object({ organizationType, role: z.enum(ROLE_KEYS) });

/** Refuses a role that does not belong to the chosen organisation type. */
function assertRoleBelongsToType(body: unknown): void {
  const picked = typeAndRoleSchema.safeParse(body);
  if (picked.success && !getRoleDefinition(picked.data.organizationType, picked.data.role)) {
    const typeLabel = ORGANIZATION_TYPES[picked.data.organizationType].label;
    throw badRequest('ROLE_NOT_IN_ORGANIZATION_TYPE', `That role is not available for a ${typeLabel}.`);
  }
}

/** The role part of a sign-up, used on its own by "add another account". */
export function parseRegistration(body: unknown): RegistrationInput {
  assertRoleBelongsToType(body);
  const result = registrationSchema.safeParse(body ?? {});
  if (!result.success) throw validationError(result.error.issues);
  return result.data;
}

const PERSONAL_KEYS = ['fullName', 'email', 'phone', 'password'] as const;

/**
 * A sign-up body is the personal details plus the fields for the chosen role,
 * all at the top level. Problems in both halves are reported together.
 */
export function parseRegisterBody(body: unknown): { personal: PersonalInput; registration: RegistrationInput } {
  const source: Record<string, unknown> =
    typeof body === 'object' && body !== null && !Array.isArray(body) ? { ...(body as Record<string, unknown>) } : {};

  const personalFields: Record<string, unknown> = {};
  for (const key of PERSONAL_KEYS) {
    if (key in source) personalFields[key] = source[key];
    delete source[key];
  }

  assertRoleBelongsToType(source);
  const personal = personalSchema.safeParse(personalFields);
  const registration = registrationSchema.safeParse(source);

  if (!personal.success || !registration.success) {
    throw validationError([...(personal.error?.issues ?? []), ...(registration.error?.issues ?? [])]);
  }
  return { personal: personal.data, registration: registration.data };
}

// ---------------------------------------------------------------------------
// Sign-in and sessions
// ---------------------------------------------------------------------------

export const loginSchema = z.strictObject({
  /** Email address or phone number. */
  identifier: z.string('Email or phone number is required.').trim().min(3).max(254),
  password: passwordSchema,
});

export const selectMembershipSchema = z.strictObject({
  membershipId: z.number().int().positive(),
});

export const refreshSchema = z.strictObject({
  refreshToken: z.string().min(20).max(200),
});

export type LoginInput = z.infer<typeof loginSchema>;

// ---------------------------------------------------------------------------
// Profile changes
// ---------------------------------------------------------------------------

const personalChanges = {
  fullName: z.string().trim().min(2, 'Enter your full name.').max(120).optional(),
  /** Send null to remove the phone number. */
  phone: phoneSchema.nullable().optional(),
};

/**
 * What each role may change about the account it is signed in to, on top of
 * name and phone. These are the same details that role gave at sign-up.
 * Roles not listed here (security, parent) can only change name and phone.
 */
const roleChanges = {
  estate_admin: {
    estateName: text('Estate name', 150).optional(),
    address: text('Estate address', 255).optional(),
    city: text('City or state', 100).optional(),
    totalHouses: z
      .number('Total number of houses must be a number.')
      .int('Total number of houses must be a whole number.')
      .min(1, 'Total number of houses must be at least 1.')
      .max(100_000)
      .optional(),
  },
  school_admin: {
    schoolName: text('School name', 150).optional(),
    schoolType: z.enum(SCHOOL_TYPES, 'Select the school type.').optional(),
    location: text('School location', 255).optional(),
  },
  event_organizer: {
    organizerName: text('Organizer name', 150).optional(),
    description: text('Description', 1000).optional(),
  },
  resident: {
    streetId: pickedId('your street').optional(),
    houseId: pickedId('your house').optional(),
  },
  teacher: {
    classId: pickedId('your class').optional(),
  },
} as const;

/** Every field any role could send; the schema for a role accepts only its own subset. */
export interface UpdateProfileInput {
  fullName?: string;
  phone?: string | null;
  estateName?: string;
  address?: string;
  city?: string;
  totalHouses?: number;
  schoolName?: string;
  schoolType?: (typeof SCHOOL_TYPES)[number];
  location?: string;
  organizerName?: string;
  description?: string;
  streetId?: number;
  houseId?: number;
  classId?: number;
}

/**
 * Parses an edit-profile body for the role the user is acting as (null when
 * no account is selected). Fields that belong to another role are rejected.
 */
export function parseProfileUpdate(role: RoleKey | null, body: unknown): UpdateProfileInput {
  const extra = role && role in roleChanges ? roleChanges[role as keyof typeof roleChanges] : {};
  const schema = z
    .strictObject({ ...personalChanges, ...extra })
    .refine((value) => Object.values(value).some((field) => field !== undefined), 'Send at least one field to change.')
    .refine(
      (value) => (value as UpdateProfileInput).streetId === undefined || (value as UpdateProfileInput).houseId !== undefined,
      { path: ['houseId'], message: 'Select your house.' },
    )
    .refine(
      (value) => (value as UpdateProfileInput).houseId === undefined || (value as UpdateProfileInput).streetId !== undefined,
      { path: ['streetId'], message: 'Select your street.' },
    );

  const result = schema.safeParse(body ?? {});
  if (!result.success) throw validationError(result.error.issues);
  return result.data as UpdateProfileInput;
}

export const changePasswordSchema = z.strictObject({
  currentPassword: z.string('Current password is required.').min(1, 'Current password is required.').max(PASSWORD_MAX_LENGTH),
  newPassword: z.string('New password is required.').min(1, 'New password is required.').max(PASSWORD_MAX_LENGTH),
});

export const changeEmailSchema = z.strictObject({
  newEmail: emailSchema,
  currentPassword: z.string('Current password is required.').min(1, 'Current password is required.').max(PASSWORD_MAX_LENGTH),
});

const emailCode = z.string('Enter the 6-digit code.').trim().regex(/^\d{6}$/, 'Enter the 6-digit code.');

export const emailCodeSchema = z.strictObject({ code: emailCode });

export const forgotPasswordSchema = z.strictObject({ email: emailSchema });

export const resetPasswordSchema = z.strictObject({
  email: emailSchema,
  code: emailCode,
  newPassword: z.string('New password is required.').min(1, 'New password is required.').max(PASSWORD_MAX_LENGTH),
});

export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;
export type ChangeEmailInput = z.infer<typeof changeEmailSchema>;
