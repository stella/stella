import { and, eq } from "drizzle-orm";

import type { PermissionInput } from "@stll/permissions";

import { aiMemories } from "@/api/db/schema";
import type { AiMemoryScope } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { canManageMemory } from "@/api/handlers/memories/authorization";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { AccessibleWorkspace } from "@/api/lib/auth/accessible-workspace";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import { holdCurrentMemoryWriteAuthority } from "@/api/lib/memory/persist-explicit-memory";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import {
  lockLegalHoldOrganization,
  requireNoHold,
} from "@/api/lib/workspaces/legal-holds/holds";

const MEMORY_ERASE_PERMISSIONS = {
  organization: { firmMemory: ["update"] },
  user: { chat: ["update"] },
  workspace: { chat: ["update"], workspace: ["update"] },
} satisfies Record<AiMemoryScope, PermissionInput>;

type EraseMemoryOptions = {
  accessibleWorkspaces: readonly AccessibleWorkspace[];
  memberRole: AuthorizedMemberRole;
  memoryId: SafeId<"aiMemory">;
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  tx: Transaction;
  userId: SafeId<"user">;
};

/**
 * Permanently delete one memory. The only owner of that write for a person's
 * request, single or bulk: it proves live authority and the absence of a legal
 * hold under locks a concurrent offboarding, matter archive or hold waits for.
 */
export const eraseMemory = async ({
  accessibleWorkspaces,
  memberRole,
  memoryId,
  organizationId,
  recordAuditEvent,
  tx,
  userId,
}: EraseMemoryOptions) => {
  const memoryInOrganization = and(
    eq(aiMemories.id, memoryId),
    eq(aiMemories.organizationId, organizationId),
  );
  const target = (
    await tx
      .select({
        scope: aiMemories.scope,
        userId: aiMemories.userId,
        workspaceId: aiMemories.workspaceId,
      })
      .from(aiMemories)
      .where(memoryInOrganization)
      .limit(1)
  ).at(0);
  if (!target) {
    return { type: "not_found" } as const;
  }
  if (
    !canManageMemory({
      accessibleWorkspaces,
      currentUserId: userId,
      memberRole,
      memory: target,
    })
  ) {
    return { type: "forbidden" } as const;
  }
  // The hold fence comes before the memory row, in the order a matter deletion
  // takes them.
  await lockLegalHoldOrganization({ tx, organizationId, mode: "share" });
  if (
    !(await holdCurrentMemoryWriteAuthority({
      organizationId,
      permissions: MEMORY_ERASE_PERMISSIONS[target.scope],
      scope: target.scope,
      tx,
      userId,
      workspaceId: target.workspaceId,
    }))
  ) {
    return { type: "forbidden" } as const;
  }
  const lock = await withAggregateLock({
    aggregate: "memory",
    id: { id: memoryId, organizationId },
    mode: "update",
    tx,
  });
  if (lock.status !== "locked") {
    return { type: "not_found" } as const;
  }
  const hold = await requireNoHold({
    tx,
    organizationId,
    target: { type: "memory", memoryId },
  });
  if (hold.isErr()) {
    return { type: "held", error: hold.error } as const;
  }
  // A memory's scope and owner never change after it is written, so the row
  // read before the lock is still the one authorized above.
  const deleted = (
    await tx
      .delete(aiMemories)
      .where(and(memoryInOrganization, eq(aiMemories.scope, target.scope)))
      .returning({ id: aiMemories.id })
  ).at(0);
  if (!deleted) {
    return { type: "not_found" } as const;
  }
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.DELETE,
    resourceType: AUDIT_RESOURCE_TYPE.AI_MEMORY,
    resourceId: deleted.id,
    workspaceId: target.workspaceId,
    changes: { deleted: { old: null, new: null } },
  });
  return { type: "deleted", id: deleted.id } as const;
};
