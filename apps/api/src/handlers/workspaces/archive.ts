import { panic, Result } from "better-result";
import { and, eq, isNotNull, sql } from "drizzle-orm";

import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";

import { member } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db-types";
import {
  documentProcessingRuns,
  timeEntries,
  workspaces,
} from "@/api/db/schema";
import { organizationWorkspaceRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateRowQuery } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { archiveMatter } from "@/api/lib/workspaces/status-transition";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Archive a matter: it stops being writable and is cleared from members' " +
    "last-visited matter. Reversible with matters.unarchive, and nothing " +
    "is deleted. Refused while document processing is running in the matter " +
    "or any timer is still running there.",
  permissions: { workspace: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: organizationWorkspaceRealtimeUpdates,
  mcp: { type: "covered", by: "save_matter" },
} satisfies WorkspaceHandlerConfig;

export type ArchiveWorkspaceHandlerProps = {
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
  recordAuditEvent: AuditRecorder;
};

// Shared matter-archive logic reused by the HTTP handler and the
// `save_matter` MCP tool, so both emit identical audit events.
export const archiveWorkspaceHandler = async function* ({
  safeDb,
  workspaceId,
  recordAuditEvent,
}: ArchiveWorkspaceHandlerProps) {
  const outcome = yield* Result.await(
    safeDb(async (tx) => {
      const scope = await tx.query.workspaces.findFirst({
        where: { id: { eq: workspaceId } },
        columns: { organizationId: true },
      });
      if (!scope) {
        return "archived" as const;
      }
      const organizationId = brandPersistedOrganizationId(scope.organizationId);
      // Timer starts take this advisory lock before inserting. Acquire it
      // before the workspace row lock to keep lock ordering acyclic, then hold
      // it through the active-timer check so archive cannot strand a timer
      // that starts concurrently.
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${workspaceId}))`,
      );
      // Lock the workspace before inspecting dispatches. OCR takes this same
      // lock immediately before it claims a run, so archive cannot race a
      // provider dispatch after the workspace becomes read-only.
      const acquisition = await withAggregateRowQuery({
        tx,
        aggregate: "workspace",
        id: { id: workspaceId, organizationId },
        mode: "update",
        select: (lockTx) =>
          lockTx
            .select({
              id: workspaces.id,
              organizationId: workspaces.organizationId,
              status: workspaces.status,
            })
            .from(workspaces),
      });
      const workspace = acquisition.rows.at(0);
      if (workspace?.status === WORKSPACE_STATUS.active) {
        const runningOcrRuns = await tx
          .select({ id: documentProcessingRuns.id })
          .from(documentProcessingRuns)
          .where(
            and(
              eq(documentProcessingRuns.workspaceId, workspaceId),
              eq(documentProcessingRuns.status, "running"),
            ),
          )
          .limit(1);
        if (runningOcrRuns.at(0)) {
          return "document_processing_running" as const;
        }

        const [currentTimers] = await tx
          .select({
            running: sql<boolean>`public.stella_matter_has_running_timers(${workspaceId}::uuid)`,
          })
          .from(sql`(SELECT 1) timer_presence`);
        if (
          (currentTimers ?? panic("Timer presence aggregate returned no row"))
            .running
        ) {
          return "timer_running" as const;
        }

        const runningTimers = await tx
          .select({ id: timeEntries.id })
          .from(timeEntries)
          .where(
            and(
              eq(timeEntries.workspaceId, workspaceId),
              isNotNull(timeEntries.timerStartedAt),
            ),
          )
          .limit(1);
        if (runningTimers.at(0)) {
          return "timer_running" as const;
        }
      }

      await archiveMatter({
        tx,
        organizationId,
        workspaceId,
        recordTransitionAuditEvent: async (auditTx) => {
          await recordAuditEvent(auditTx, {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
            resourceId: workspaceId,
            changes: {
              status: {
                old: WORKSPACE_STATUS.active,
                new: WORKSPACE_STATUS.archived,
              },
            },
          });
        },
      });

      // Clear lastActiveWorkspaceId for members pointing to this
      // workspace so they don't get redirected to an archived workspace.
      // audit: skip - navigation pointer cleanup; the archive transition above records the status change
      await tx
        .update(member)
        .set({ lastActiveWorkspaceId: null })
        .where(eq(member.lastActiveWorkspaceId, workspaceId));
      return "archived" as const;
    }),
  );

  if (outcome === "document_processing_running") {
    return Result.err(
      new HandlerError({
        status: 409,
        message: "Wait for document processing to finish before archiving",
      }),
    );
  }

  if (outcome === "timer_running") {
    return Result.err(
      new HandlerError({
        status: 409,
        message: "Stop active timers before archiving this matter",
      }),
    );
  }

  return Result.ok({ success: true as const });
};

const archiveWorkspace = createSafeHandler(
  config,
  async function* ({ safeDb, workspaceId, recordAuditEvent }) {
    return yield* archiveWorkspaceHandler({
      safeDb,
      workspaceId,
      recordAuditEvent,
    });
  },
);

export default archiveWorkspace;
