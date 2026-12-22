import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { resultTx } from "@/api/db/safe-db";
import type { SafeDb } from "@/api/db/safe-db-types";
import { entityLinks } from "@/api/db/schema";
import { taskRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { taskLinkAccess } from "@/api/handlers/tasks/entity-links/access";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { TASK_LINK_AUDIT_CHANGE } from "@/api/lib/tasks/entity-link-audit";

const deleteEntityLinkBodySchema = v.object({
  linkId: resourceIdSchema("entityLink"),
});

export type DeleteEntityLinkHandlerProps = {
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
  recordAuditEvent: AuditRecorder;
  body: v.InferOutput<typeof deleteEntityLinkBodySchema>;
};

// Shared entity-link deletion logic reused by the HTTP handler and the
// `save_task` MCP tool, so both emit identical audit events.
export const deleteEntityLinkHandler = async function* ({
  safeDb,
  workspaceId,
  recordAuditEvent,
  body,
}: DeleteEntityLinkHandlerProps) {
  yield* Result.await(
    resultTx(safeDb, async (tx) => {
      // Validate the exact pair removed, including changes committed while
      // waiting for this write. resultTx rolls the deletion back on refusal.
      const rows = await tx
        .delete(entityLinks)
        .where(
          and(
            eq(entityLinks.id, body.linkId),
            eq(entityLinks.workspaceId, workspaceId),
          ),
        )
        .returning({
          id: entityLinks.id,
          sourceEntityId: entityLinks.sourceEntityId,
          targetEntityId: entityLinks.targetEntityId,
        });
      const link = rows.at(0);
      if (!link) {
        return Result.err(
          new HandlerError({ status: 404, message: "Link not found" }),
        );
      }
      const access = await taskLinkAccess(tx, { workspaceId, ...link });
      switch (access.status) {
        case "not-found":
          return panic("Entity link is missing a linked entity");
        case "no-task":
          return Result.err(
            new HandlerError({
              status: 400,
              message: "This endpoint only manages task links",
            }),
          );
        case "read-only":
          return Result.err(
            new HandlerError({ status: 409, message: "Task is read-only" }),
          );
        case "writable":
          break;
        default:
          access satisfies never;
          return panic("Unknown task link access");
      }

      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
        resourceId: access.taskEntityId,
        metadata: {
          kind: "task",
          change: TASK_LINK_AUDIT_CHANGE.REMOVED,
          linkId: link.id,
          sourceEntityId: link.sourceEntityId,
          targetEntityId: link.targetEntityId,
        },
      });
      return Result.ok(undefined);
    }),
  );

  return Result.ok({ success: true });
};

const deleteEntityLink = createSafeHandler(
  {
    effect: "write",
    contract: "patch",
    description:
      "Remove one link between a task and another document, folder, or task, " +
      "addressed by the link id. Both linked items survive; a link with a task " +
      "on neither end, and a read-only task, are refused.",
    permissions: { entity: ["update"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    realtime: taskRealtimeUpdates,
    mcp: { type: "covered", by: "save_task" },
    body: deleteEntityLinkBodySchema,
  },
  async function* ({ workspaceId, body, safeDb, recordAuditEvent }) {
    return yield* deleteEntityLinkHandler({
      safeDb,
      workspaceId,
      recordAuditEvent,
      body,
    });
  },
);

export default deleteEntityLink;
