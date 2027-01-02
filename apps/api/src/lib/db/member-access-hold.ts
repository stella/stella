import { and, eq, inArray } from "drizzle-orm";

import type { PermissionInput } from "@stll/permissions";

import { workspaces } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockMatterAccessAssignments,
  lockMatterAccessWorkspaceRows,
  lockMemberAccessRow,
  lockWorkspaceLifecycles,
} from "@/api/lib/db/aggregate-lock";
import { isMemberRole } from "@/api/lib/member-roles";
import {
  type AuthorizedMemberRole,
  hasMemberPermission,
  withCurrentMemberRole,
} from "@/api/lib/permission-authorization";
import { memberReachesMatterSql } from "@/api/lib/workspaces/authorized-workspace-ids";
import { roleReachesMatterSql } from "@/api/lib/workspaces/matter-visibility";
import { visibleWorkspaceSql } from "@/api/lib/workspaces/visible-workspace-sql";

/**
 * How the hold takes the matters' rows:
 * - `share`: only those the member's role reaches, for work that writes
 *   nothing that locks the matter's row more strongly;
 * - `no key update`, `update`: every matter, in the strength the
 *   transaction's own writes need, since a lock is not raised later;
 * - `key and update`: the matters' keys too, before their rows.
 */
export type MatterHoldMode =
  "share" | "no key update" | "update" | "key and update";

type HoldMemberAccessOptions = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  /** Matters the transaction's work depends on; empty for organization-only
   *  work. */
  workspaceIds: readonly SafeId<"workspace">[];
  /** `share` when omitted. */
  matterMode?: MatterHoldMode;
  /** When set, only matters where this operation is still authorized count. */
  permission?: { authority: AuthorizedMemberRole; required: PermissionInput };
};

export type MemberAccessHold =
  | { type: "not-member" }
  /** `workspaceIds` is the subset of the requested matters still reachable;
   *  a caller that needs every one compares lengths. */
  | { type: "held"; workspaceIds: readonly SafeId<"workspace">[] };

/**
 * Hold a member's current access for the rest of `tx`.
 *
 * Locks the organization member and requested matter assignments `FOR SHARE`.
 * An unassigned matter the member's role reaches through its visibility holds
 * its matter row. Work that writes to a matter names the `matterMode` it needs,
 * and the rows are then taken between the member and the assignments. The final
 * reach decision uses a later statement and only identities covered by those
 * locks, so it sees changes committed before acquisition.
 *
 * Reads the rows directly rather than through the RLS access view, so the
 * answer is the same on a membership-scoped handle and on a handle pinned to
 * a stored matter.
 */
export const holdMemberAccessOnTx = async (
  tx: Transaction,
  {
    organizationId,
    userId,
    workspaceIds,
    matterMode = "share",
    permission,
  }: HoldMemberAccessOptions,
): Promise<MemberAccessHold> => {
  const scope = { tx, organizationId, userId, mode: "share" } as const;
  const organizationMember = await lockMemberAccessRow(scope);
  if (organizationMember === undefined) {
    return { type: "not-member" };
  }
  if (
    permission &&
    (!isMemberRole(organizationMember.role) ||
      !hasMemberPermission(
        withCurrentMemberRole({
          authority: permission.authority,
          role: organizationMember.role,
          billingAccess: organizationMember.billingAccess,
        }),
        permission.required,
      ))
  ) {
    return { type: "held", workspaceIds: [] };
  }
  const requested = [...new Set(workspaceIds)];
  if (requested.length === 0) {
    return { type: "held", workspaceIds: [] };
  }
  if (matterMode !== "share") {
    if (matterMode === "key and update") {
      await lockWorkspaceLifecycles(tx, requested);
    }
    await lockMatterAccessWorkspaceRows({
      tx,
      organizationId,
      workspaceIds: requested,
      mode: matterMode === "key and update" ? "update" : matterMode,
    });
  }
  const assigned = await lockMatterAccessAssignments({
    ...scope,
    workspaceIds: requested,
    where: visibleWorkspaceSql(),
  });
  const covered = new Set(assigned.map((row) => row.workspaceId));
  // The lock scope only: assigned matters hold assignment rows, and an
  // unassigned matter the member's role reaches holds its matter row, so a
  // visibility change waits for this transaction. The later database query
  // alone decides reach.
  const matterRows = await lockMatterAccessWorkspaceRows({
    ...scope,
    workspaceIds: requested.filter((id) => !covered.has(id)),
    where: and(
      visibleWorkspaceSql(),
      roleReachesMatterSql(organizationMember.role),
    ),
  });
  for (const { id } of matterRows) {
    covered.add(id);
  }
  const candidates = requested.filter((id) => covered.has(id));
  if (candidates.length === 0) {
    return { type: "held", workspaceIds: [] };
  }
  const reachable = await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(
      and(
        inArray(workspaces.id, candidates),
        eq(workspaces.organizationId, organizationId),
        visibleWorkspaceSql(),
        memberReachesMatterSql({ organizationId, userId }, workspaces.id),
      ),
    );
  const held = new Set(reachable.map(({ id }) => id));
  return {
    type: "held",
    workspaceIds: requested.filter((id) => held.has(id)),
  };
};
