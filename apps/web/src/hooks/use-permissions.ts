import { useQuery } from "@tanstack/react-query";

import type { OrganizationRoleName } from "@stll/auth-model";
import { memberHasPermissions } from "@stll/permissions";
import type { PermissionInput } from "@stll/permissions";

import { activeMemberOptions, roleOptions } from "@/lib/auth-queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

type MemberStanding =
  | { type: "pending" }
  | { type: "unreadable" }
  | { type: "known"; role: OrganizationRoleName; billingAccess: boolean };

/**
 * The active member's role and billing grant, as far as deciding the
 * requested permissions needs them. The grant is read only when the role
 * alone does not hold them. A failed refresh keeps the last answer because
 * removing a control can also discard its open form's draft. The API checks
 * the current role on every request. A newly read role applies immediately.
 */
export const useMemberStanding = (
  permissions: PermissionInput,
): MemberStanding => {
  const roleView = queryView(useQuery(roleOptions));
  useQueryViewError(roleView, "usePermissions:query");

  const needsMemberGrant =
    permissions.billing?.includes("read") === true &&
    roleView.type === "items" &&
    !memberHasPermissions({
      role: roleView.items,
      billingAccess: false,
      permissions,
    });
  const memberView = queryView(
    useQuery({
      ...activeMemberOptions,
      enabled: needsMemberGrant,
    }),
  );
  useQueryViewError(memberView, "usePermissions:member-query");

  if (roleView.type === "pending") {
    return { type: "pending" };
  }
  if (roleView.type !== "items") {
    return { type: "unreadable" };
  }
  if (needsMemberGrant && memberView.type === "pending") {
    return { type: "pending" };
  }
  return {
    type: "known",
    role: roleView.items,
    billingAccess:
      memberView.type === "items" && memberView.items.billingAccess,
  };
};

/**
 * Returns whether the active member's role grants the requested
 * permissions. Fails closed: a missing/loading role yields `false`
 * so chrome cannot accidentally expose destructive actions before
 * the role cache hydrates.
 */
export const usePermissions = (permissions: PermissionInput): boolean => {
  const standing = useMemberStanding(permissions);
  return (
    standing.type === "known" &&
    memberHasPermissions({
      role: standing.role,
      billingAccess: standing.billingAccess,
      permissions,
    })
  );
};

/**
 * Whether the active member is known to lack the requested permissions. While
 * the role loads or cannot be read there is no answer, so an action the API
 * checks anyway stays, and nobody is told they may not do what they may.
 */
export const usePermissionsRefused = (
  permissions: PermissionInput,
): boolean => {
  const standing = useMemberStanding(permissions);
  return (
    standing.type === "known" &&
    !memberHasPermissions({
      role: standing.role,
      billingAccess: standing.billingAccess,
      permissions,
    })
  );
};
