import { Result } from "better-result";
import { eq, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  RESOURCE_TYPE,
  resourceRef,
  resourceUpdatedChange,
} from "@stll/api-contract";

import { resultTx } from "@/api/db/safe-db";
import { workspaceViews } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import type { AuditEvent } from "@/api/lib/audit-log";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  AVT_LAYOUT_FEATURE_ACCESS,
  avtViewAccessStatus,
  isAvtLayoutVisible,
} from "@/api/lib/auth/feature-access/view-eligibility";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { lockWorkspaceViewsForReorder } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { broadcastWorkspaceResourceChanges } from "@/api/lib/resource-realtime";
import { sqlCaseFragment } from "@/api/lib/sql-case-expression";
import {
  checkOrder,
  expectedOrderSchema,
} from "@/api/lib/write-contract/order";

const config = {
  effect: "write",
  contract: "replace",
  precondition: { type: "revision", fields: ["expectedOrder"] },
  featureAccess: AVT_LAYOUT_FEATURE_ACCESS,
  description:
    "Set the tab order of a matter's views. viewIds must name every view of " +
    "the matter exactly once in the order you want; a partial list, an " +
    "unknown id, or a duplicate is refused. Only positions change.",
  permissions: { view: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "workspace_schema",
    consumesServices: false,
  },
  body: v.object({
    expectedOrder: expectedOrderSchema,
    viewIds: v.pipe(
      v.array(resourceIdSchema("workspaceView")),
      v.minLength(1),
      v.maxLength(LIMITS.viewsCount),
    ),
  }),
} satisfies WorkspaceHandlerConfig;

const reorderViews = createSafeHandler(
  config,
  async function* ({
    safeDb,
    workspaceId,
    body: { viewIds, expectedOrder },
    recordAuditEvent,
    featureAccessSnapshot,
    session,
    user,
  }) {
    const requestedIds = new Set(viewIds);
    if (requestedIds.size !== viewIds.length) {
      return Result.err(
        new HandlerError({ status: 400, message: "Duplicate view IDs" }),
      );
    }

    // Validate before mutating: lock and check that all supplied IDs
    // match the existing views in this workspace in one transaction.
    yield* Result.await(
      resultTx(safeDb, async (tx) => {
        const locked = await lockWorkspaceViewsForReorder(
          tx,
          workspaceId,
          LIMITS.viewsCount + 1,
        );
        const existing = locked.rows;

        const accessStatus = avtViewAccessStatus({
          snapshot: featureAccessSnapshot,
          organizationId: session.activeOrganizationId,
          userId: user.id,
        });
        if (
          existing.some(
            (view) =>
              requestedIds.has(view.id) &&
              !isAvtLayoutVisible(view.layout, accessStatus),
          )
        ) {
          return Result.err(
            new HandlerError({ status: 404, message: "Not found" }),
          );
        }
        if (
          requestedIds.size !== existing.length ||
          existing.some((view) => !requestedIds.has(view.id))
        ) {
          return Result.err(
            new HandlerError({
              status: 400,
              message: "View IDs must include all views in the workspace",
            }),
          );
        }

        const conflict = checkOrder(existing, expectedOrder);
        if (conflict) {
          return Result.err(conflict);
        }

        const cases = viewIds.map(
          (id, i) => sql`when ${workspaceViews.id} = ${id} then ${i}::integer`,
        );

        const oldPositionById = new Map(
          existing.map((view) => [view.id, view.position]),
        );
        const movedEvents: AuditEvent[] = [];
        for (const [i, id] of viewIds.entries()) {
          const oldPosition = oldPositionById.get(id);
          if (oldPosition !== undefined && oldPosition !== i) {
            movedEvents.push({
              action: AUDIT_ACTION.UPDATE,
              resourceType: AUDIT_RESOURCE_TYPE.VIEW,
              resourceId: id,
              changes: { position: { old: oldPosition, new: i } },
              metadata: { reason: "reorder" },
            });
          }
        }

        await tx
          .update(workspaceViews)
          .set({
            position: sqlCaseFragment({
              branches: cases,
              fallback: sql`${workspaceViews.position}`,
            }),
          })
          .where(locked.where(eq(workspaceViews.workspaceId, workspaceId)));

        await recordAuditEvent(tx, movedEvents);
        return Result.ok({});
      }),
    );

    broadcastWorkspaceResourceChanges(
      workspaceId,
      viewIds.map((id) =>
        resourceUpdatedChange(
          resourceRef({ type: RESOURCE_TYPE.WORKSPACE_VIEW, id }),
        ),
      ),
    );

    return Result.ok({});
  },
);

export default reorderViews;
