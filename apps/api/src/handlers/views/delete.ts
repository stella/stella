import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract";

import { resultTx } from "@/api/db/safe-db";
import { workspaceViews } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  AVT_LAYOUT_FEATURE_ACCESS,
  avtViewAccessStatus,
  isAvtLayoutVisible,
} from "@/api/lib/auth/feature-access/view-eligibility";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { lockWorkspaceViewsForRemoval } from "@/api/lib/db/aggregate-lock";
import { singleDeletedRow } from "@/api/lib/db/single-deletion";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { broadcastWorkspaceResourceDeleted } from "@/api/lib/resource-realtime";
import { isRequiredViewLayout } from "@/api/lib/views";
import { parseStoredViewLayout } from "@/api/lib/views-schema";

const config = {
  effect: "write",
  contract: "patch",
  featureAccess: AVT_LAYOUT_FEATURE_ACCESS,
  description:
    "Delete one view (a shared tab) from a matter, removing it for everyone " +
    "with access. Refused when it is the matter's last view, or the last view " +
    "of a layout the matter must keep (overview, table, filesystem, kanban); " +
    "past report exports keep their own layout snapshot.",
  permissions: { view: ["delete"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "workspace_schema",
    consumesServices: false,
  },
  params: workspaceParams({ viewId: resourceIdSchema("workspaceView") }),
} satisfies WorkspaceHandlerConfig;

const deleteView = createSafeHandler(
  config,
  async function* ({
    safeDb,
    workspaceId,
    params: { viewId },
    recordAuditEvent,
    featureAccessSnapshot,
    session,
    user,
  }) {
    yield* Result.await(
      resultTx(safeDb, async (tx) => {
        const allViews = await lockWorkspaceViewsForRemoval(tx, workspaceId);
        const target = allViews.find((v) => v.id === viewId);
        if (!target) {
          return Result.err(
            new HandlerError({ status: 404, message: "View not found" }),
          );
        }

        if (
          !isAvtLayoutVisible(
            target.layoutType,
            avtViewAccessStatus({
              snapshot: featureAccessSnapshot,
              organizationId: session.activeOrganizationId,
              userId: user.id,
            }),
          )
        ) {
          return Result.err(
            new HandlerError({ status: 404, message: "Not found" }),
          );
        }
        if (allViews.length <= 1) {
          return Result.err(
            new HandlerError({
              status: 400,
              message: "Cannot delete the last view",
            }),
          );
        }

        const targetLayoutType = parseStoredViewLayout(target.layoutType).type;
        if (isRequiredViewLayout(targetLayoutType)) {
          const sameLayoutCount = allViews.filter(
            (v) =>
              parseStoredViewLayout(v.layoutType).type === targetLayoutType,
          ).length;

          if (sameLayoutCount <= 1) {
            return Result.err(
              new HandlerError({
                status: 400,
                message: `Cannot delete the last ${targetLayoutType} view`,
              }),
            );
          }
        }

        const deleted = singleDeletedRow(
          await tx
            .delete(workspaceViews)
            .where(
              and(
                eq(workspaceViews.id, target.id),
                eq(workspaceViews.workspaceId, workspaceId),
              ),
            )
            .returning({ id: workspaceViews.id, name: workspaceViews.name }),
          target.id,
        );
        if (!deleted) {
          return panic("Locked workspace view disappeared during removal");
        }

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.DELETE,
          resourceType: AUDIT_RESOURCE_TYPE.VIEW,
          resourceId: deleted.id,
          changes: {
            deleted: {
              old: { name: deleted.name, layoutType: targetLayoutType },
              new: null,
            },
          },
        });

        return Result.ok({});
      }),
    );

    broadcastWorkspaceResourceDeleted(
      workspaceId,
      resourceRef({ type: RESOURCE_TYPE.WORKSPACE_VIEW, id: viewId }),
    );

    return Result.ok({});
  },
);

export default deleteView;
