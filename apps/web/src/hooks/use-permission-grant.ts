import { panic } from "better-result";

import type { PermissionInput } from "@stll/permissions";

import { useMemberStanding } from "@/hooks/use-permissions";
import { permissionGrantFor } from "@/lib/permissions/permission-grant";
import type { PermissionGrant } from "@/lib/permissions/permission-grant";

export type PermissionGrantState<P> =
  | { type: "pending" }
  | { type: "granted"; grant: PermissionGrant<P> }
  | { type: "denied" };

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
    case "known": {
      const grant = permissionGrantFor({
        role: standing.role,
        billingAccess: standing.billingAccess,
        permissions,
      });
      return grant === null ? { type: "denied" } : { type: "granted", grant };
    }
    default:
      standing satisfies never;
      return panic("Unhandled member standing");
  }
};
