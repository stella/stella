import type { OrganizationRoleName } from "@stll/auth-model";
import {
  assignableRoles,
  isOrganizationManagementRole,
} from "@stll/permissions";

export const hasOrganizationManagementAccess = (
  role: string | undefined,
): boolean => role !== undefined && isOrganizationManagementRole(role);

export const roleAssignmentOptions = (
  actorRole: OrganizationRoleName | undefined,
) =>
  (actorRole === undefined ? [] : assignableRoles(actorRole)).map((value) => ({
    value,
  }));

/** Most invites are for colleagues, so the standard role leads. */
export const defaultInviteRole = (
  roles: readonly OrganizationRoleName[],
): OrganizationRoleName | undefined =>
  roles.includes("member") ? "member" : roles.at(-1);
