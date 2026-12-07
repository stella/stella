import { Result } from "better-result";

import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";

import type { SafeDb } from "@/api/db/safe-db-types";
import { organizationWorkspaceRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { reopenArchivedMatter } from "@/api/lib/workspaces/status-transition";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Return an archived matter to active so it is writable again. The " +
    "counterpart of matters.archive: a matter that is not archived is " +
    "left exactly as it is.",
  permissions: { workspace: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: organizationWorkspaceRealtimeUpdates,
  mcp: { type: "covered", by: "save_matter" },
  // The one operation an archived matter admits.
  workspaceStatus: "active-or-archived",
} satisfies WorkspaceHandlerConfig;

export type UnarchiveWorkspaceHandlerProps = {
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
  recordAuditEvent: AuditRecorder;
};

// Shared matter-unarchive logic reused by the HTTP handler and the
// `save_matter` MCP tool, so both emit identical audit events.
export const unarchiveWorkspaceHandler = async function* ({
  safeDb,
  workspaceId,
  recordAuditEvent,
}: UnarchiveWorkspaceHandlerProps) {
  yield* Result.await(
    safeDb(async (tx) => {
      await reopenArchivedMatter({
        tx,
        workspaceId,
        recordTransitionAuditEvent: async (auditTx) => {
          await recordAuditEvent(auditTx, {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
            resourceId: workspaceId,
            changes: {
              status: {
                old: WORKSPACE_STATUS.archived,
                new: WORKSPACE_STATUS.active,
              },
            },
          });
        },
      });
    }),
  );

  return Result.ok({ success: true as const });
};

const unarchiveWorkspace = createSafeHandler(
  config,
  async function* ({ safeDb, workspaceId, recordAuditEvent }) {
    return yield* unarchiveWorkspaceHandler({
      safeDb,
      workspaceId,
      recordAuditEvent,
    });
  },
);

export default unarchiveWorkspace;
