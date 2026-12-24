import { useQuery } from "@tanstack/react-query";

import type { OrganizationRoleName } from "@stll/auth-model";
import { memberHasPermissions } from "@stll/permissions";
import type { PermissionInput } from "@stll/permissions";

import { activeMemberOptions, roleOptions } from "@/lib/auth-queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

type KnownStanding = { role: OrganizationRoleName; billingAccess: boolean };
type MemberStanding =
  | { type: "pending" }
  /** The last refresh failed; `lastKnown` is what the one before it read. */
  | { type: "unreadable"; lastKnown: KnownStanding | null }
  | ({ type: "known" } & KnownStanding);

/**
 * The active member's role and billing grant, as far as deciding the
 * requested permissions needs them. The grant is read only when the role
 * alone does not hold them.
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
    return { type: "unreadable", lastKnown: null };
  }
  if (needsMemberGrant && memberView.type === "pending") {
    return { type: "pending" };
  }
  const standing = {
    role: roleView.items,
    billingAccess:
      memberView.type === "items" && memberView.items.billingAccess,
  };
  const isStale =
    roleView.refetchError !== undefined ||
    (memberView.type === "items" && memberView.refetchError !== undefined);
  return isStale
    ? { type: "unreadable", lastKnown: standing }
    : { type: "known", ...standing };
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
