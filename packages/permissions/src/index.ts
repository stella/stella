import { createAccessControl } from "better-auth/plugins/access";

import type { OrganizationRoleName } from "@stll/auth-model";
import { ORGANIZATION_ROLE_NAMES } from "@stll/auth-model";

import { ROLE_GRANTS, statements } from "./role-grants";
import type { PermissionInput, PermissionMap } from "./role-grants";

export type { PermissionInput } from "./role-grants";
export { roleAllows, statements } from "./role-grants";

/** Money visibility is independent of matter access and billing mutations. */
export const BILLING_READ_PERMISSION = {
  billing: ["read"],
} as const satisfies PermissionInput;

/** Reading monetary data also requires the matter read grant, including on attenuated credentials. */
export const withBillingRead = <const T extends Partial<PermissionMap>>(
  permissions: T,
) => {
  const { workspace, ...operationPermissions } = permissions;
  return {
    ...operationPermissions,
    ...BILLING_READ_PERMISSION,
    workspace:
      workspace === undefined
        ? ["read" as const]
        : [...new Set(["read" as const, ...workspace])],
  };
};

/** Spelled out, so its type names exactly the rights it asks for. */
export const BILLING_MATTER_READ_PERMISSION = {
  billing: ["read"],
  workspace: ["read"],
} satisfies PermissionInput;

/** Reading a rate card shows money, so it needs the matter read grant too. */
export const RATE_CARD_READ_PERMISSION = {
  rate: ["read"],
  ...BILLING_MATTER_READ_PERMISSION,
} satisfies PermissionInput;

export const ac = createAccessControl(statements);

/**
 * The roles that hold `managementStellaGrants`: they administer the firm's
 * shared configuration and content (team skills, rates, firm memory). Code
 * that gates on "admin or owner" reads this list, and so does row-level
 * security, so the role set lives in one place.
 */
export const ORGANIZATION_MANAGEMENT_ROLES = [
  "owner",
  "admin",
] as const satisfies readonly OrganizationRoleName[];

type OrganizationManagementRole =
  (typeof ORGANIZATION_MANAGEMENT_ROLES)[number];

export const isOrganizationManagementRole = (
  role: string,
): role is OrganizationManagementRole =>
  ORGANIZATION_MANAGEMENT_ROLES.some(
    (managementRole) => managementRole === role,
  );

/**
 * The roles that reach a matter visible to admins and assigned members
 * (`admins_and_assigned`, and every wider level) without a matter
 * assignment. The database rule (`stella_authorized_workspace_ids` and the
 * `stella_authorized_workspaces` view) repeats this list in SQL; the API's
 * RLS coverage test binds the two.
 */
export const MATTER_ADMIN_ROLES = [
  "owner",
  "admin",
] as const satisfies readonly OrganizationRoleName[];

/**
 * The organization's own people: every role except `external`. They reach a
 * matter visible to all members (`all_members`) without an assignment, and
 * only they can keep an assigned-only matter reachable. External users reach
 * a matter only through an assignment, at every visibility.
 */
export const INTERNAL_MEMBER_ROLES = [
  "owner",
  "admin",
  "member",
  "intern",
] as const satisfies readonly OrganizationRoleName[];

export const isInternalMemberRole = (
  role: string,
): role is (typeof INTERNAL_MEMBER_ROLES)[number] =>
  INTERNAL_MEMBER_ROLES.some((internal) => internal === role);

export const roles = {
  owner: ac.newRole(ROLE_GRANTS.owner),
  admin: ac.newRole(ROLE_GRANTS.admin),
  member: ac.newRole(ROLE_GRANTS.member),
  intern: ac.newRole(ROLE_GRANTS.intern),
  external: ac.newRole(ROLE_GRANTS.external),
} satisfies Record<OrganizationRoleName, unknown>;

/** Single product roles an actor can assign through membership management. */
export const assignableRoles = (
  actorRole: keyof typeof roles,
): readonly OrganizationRoleName[] => {
  if (!isOrganizationManagementRole(actorRole)) {
    return [];
  }
  return ORGANIZATION_ROLE_NAMES.filter(
    (role) => role !== "owner" || actorRole === "owner",
  );
};

type MemberPermissionsOptions = {
  role: OrganizationRoleName;
  billingAccess: boolean;
  permissions: PermissionInput;
};

const billingRoles = new Map<
  OrganizationRoleName,
  ReturnType<typeof ac.newRole>
>();

const billingRoleFor = (role: OrganizationRoleName) => {
  const cached = billingRoles.get(role);
  if (cached !== undefined) {
    return cached;
  }
  const built = ac.newRole({
    ...roles[role].statements,
    ...BILLING_READ_PERMISSION,
  });
  billingRoles.set(role, built);
  return built;
};

/** Role grants plus the one assignable member grant; credential attenuation follows this decision. */
export const memberHasPermissions = ({
  role,
  billingAccess,
  permissions,
}: MemberPermissionsOptions): boolean =>
  (billingAccess ? billingRoleFor(role) : roles[role]).authorize(permissions)
    .success;
