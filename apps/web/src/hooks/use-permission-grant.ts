import { panic } from "better-result";

import type { OrganizationRoleName } from "@stll/auth-model";
import type { PermissionInput } from "@stll/permissions";

import { useMemberStanding } from "@/hooks/use-permissions";
import { permissionGrantFor } from "@/lib/organization/permissions/permission-grant";
import type { PermissionGrant } from "@/lib/organization/permissions/permission-grant";

export type PermissionGrantState<P> =
  | { type: "pending" }
  | { type: "granted"; grant: PermissionGrant<P> }
  | { type: "denied" };

type GrantForOptions<P extends PermissionInput> = {
  role: OrganizationRoleName;
  billingAccess: boolean;
  permissions: P;
};

const grantStateFor = <const P extends PermissionInput>(
  options: GrantForOptions<P>,
): PermissionGrantState<P> => {
  const grant = permissionGrantFor(options);
  return grant === null ? { type: "denied" } : { type: "granted", grant };
};

/**
 * The signed-in member's grant for `permissions`, which a read of protected
 * data asks for. "pending" is kept apart from "denied": a form that works
 * without the read must not take a member who may read for one who may not
 * while the role loads.
 */
export const usePermissionGrant = <const P extends PermissionInput>(
  permissions: P,
): PermissionGrantState<P> => {
  const standing = useMemberStanding(permissions);
  switch (standing.type) {
    case "pending":
      return { type: "pending" };
    case "unreadable":
      return { type: "denied" };
    case "known":
      return grantStateFor({
        role: standing.role,
        billingAccess: standing.billingAccess,
        permissions,
      });
    default:
      standing satisfies never;
      return panic("Unhandled member standing");
  }
};

/**
 * The grant a whole page depends on. A role change denies it at once; a role
 * that merely failed to refresh keeps the last answer, since taking the page
 * away would drop what the person typed. The API checks every read either way.
 */
export const usePageGrant = <const P extends PermissionInput>(
  permissions: P,
): PermissionGrantState<P> => {
  const standing = useMemberStanding(permissions);
  switch (standing.type) {
    case "pending":
      return { type: "pending" };
    case "unreadable":
      return standing.lastKnown === null
        ? { type: "denied" }
        : grantStateFor({ ...standing.lastKnown, permissions });
    case "known":
      return grantStateFor({
        role: standing.role,
        billingAccess: standing.billingAccess,
        permissions,
      });
    default:
      standing satisfies never;
      return panic("Unhandled member standing");
  }
};
