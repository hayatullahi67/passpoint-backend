/**
 * The fixed catalogue of organisation types and the roles inside each one.
 *
 * This is the single source of truth: sign-up rejects any type or role that
 * is not listed here, and the app builds its dropdowns from it through
 * GET /api/meta/organization-types. Keys must match the Prisma enums.
 */
export const ORGANIZATION_TYPES = {
  estate: {
    id: 1,
    label: 'Estate',
    description: 'Residential gated estates and communities',
    roles: {
      estate_admin: { label: 'Estate Admin', createsOrganization: true },
      resident: { label: 'Estate Resident', createsOrganization: false },
      estate_security: { label: 'Estate Security', createsOrganization: false },
    },
  },
  school: {
    id: 2,
    label: 'School',
    description: 'Academic schools and educational campuses',
    roles: {
      school_admin: { label: 'School Admin', createsOrganization: true },
      teacher: { label: 'Teacher', createsOrganization: false },
      parent: { label: 'Parent', createsOrganization: false },
      school_security: { label: 'School Security', createsOrganization: false },
    },
  },
  event: {
    id: 3,
    label: 'Event',
    description: 'Conferences, venues and private events',
    roles: {
      event_organizer: { label: 'Event Organizer', createsOrganization: true },
      event_security: { label: 'Event Security', createsOrganization: false },
    },
  },
} as const;

export type OrganizationTypeKey = keyof typeof ORGANIZATION_TYPES;

export type RoleKey = {
  [T in OrganizationTypeKey]: keyof (typeof ORGANIZATION_TYPES)[T]['roles'];
}[OrganizationTypeKey];

export interface RoleDefinition {
  label: string;
  /** True for the admin role that registers a new organisation at sign-up. */
  createsOrganization: boolean;
}

export const ORGANIZATION_TYPE_KEYS = Object.keys(ORGANIZATION_TYPES) as [
  OrganizationTypeKey,
  ...OrganizationTypeKey[],
];

export const ROLE_KEYS = Object.values(ORGANIZATION_TYPES).flatMap((type) =>
  Object.keys(type.roles),
) as [RoleKey, ...RoleKey[]];

/** Returns the role's definition, or null when the role does not belong to the type. */
export function getRoleDefinition(type: OrganizationTypeKey, role: RoleKey): RoleDefinition | null {
  const roles = ORGANIZATION_TYPES[type].roles as Record<string, RoleDefinition>;
  return roles[role] ?? null;
}

/** Roles that manage an organisation and approve its members. */
export const ORGANIZATION_ADMIN_ROLES = Object.values(ORGANIZATION_TYPES).flatMap((type) =>
  Object.entries(type.roles)
    .filter(([, definition]) => definition.createsOrganization)
    .map(([key]) => key),
) as RoleKey[];

export function describeRole(type: OrganizationTypeKey, role: RoleKey): string {
  return getRoleDefinition(type, role)?.label ?? role;
}

/** Shape served to the app for its organisation and role pickers. */
export function organizationTypeCatalogue() {
  return ORGANIZATION_TYPE_KEYS.map((key) => {
    const type = ORGANIZATION_TYPES[key];
    return {
      key,
      id: type.id,
      label: type.label,
      description: type.description,
      roles: Object.entries(type.roles as Record<string, RoleDefinition>).map(([roleKey, role]) => ({
        key: roleKey,
        label: role.label,
        createsOrganization: role.createsOrganization,
      })),
    };
  });
}
