import type { OrganizationRoleName } from "@stll/auth-model";
import {
  assignableRoles,
  isOrganizationManagementRole,
} from "@stll/permissions";

export const hasOrganizationManagementAccess = (
  role: string | undefined,
): boolean => role !== undefined && isOrganizationManagementRole(role);

type RoleChange = { from: OrganizationRoleName; to: OrganizationRoleName };

/** Ends the management of the organization, and the AI apps it allowed. */
export const endsOrganizationManagement = ({ from, to }: RoleChange): boolean =>
  isOrganizationManagementRole(from) && !isOrganizationManagementRole(to);

/**
 * Whether the same person could not simply take the change back: it gives or
 * takes ownership, or ends the management, whose AI apps do not come back.
 */
export const isLastingRoleChange = (change: RoleChange): boolean =>
  change.from === "owner" ||
  change.to === "owner" ||
  endsOrganizationManagement(change);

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
