import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import {
  CONVERTIBLE_VIEW_LAYOUTS,
  RESOURCE_TYPE,
  resourceRef,
} from "@stll/api-contract";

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
import { lockWorkspaceView } from "@/api/lib/db/aggregate-lock";
import { isDeploymentFeatureEnabled } from "@/api/lib/deployment-feature";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  avtLayoutErrorDetail,
  rejectAvtLayout,
} from "@/api/lib/lists/verification/view-layout";
import { broadcastWorkspaceResourceUpdated } from "@/api/lib/resource-realtime";
import { normalizeDefaultViewLayout } from "@/api/lib/views";
import {
  parseStoredViewLayout,
  preserveUnknownFilters,
  unknownFilterCount,
} from "@/api/lib/views-schema";
import { convertLayout } from "@/api/lib/views/utils";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Convert one view of a matter to another layout type (table, filesystem, " +
    "kanban, calendar, or timeline), carrying over as much of its filters and sorts as the " +
    "target layout supports. Converting to overview or correspondence, or to " +
    "the layout the view already has, is refused. Use views.update to change " +
    "a view's name or the details of its current layout.",
  featureAccess: AVT_LAYOUT_FEATURE_ACCESS,
  permissions: { view: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "workspace_schema",
    consumesServices: false,
  },
  params: workspaceParams({ viewId: resourceIdSchema("workspaceView") }),
  body: v.object({ targetType: v.picklist([...CONVERTIBLE_VIEW_LAYOUTS]) }),
} satisfies WorkspaceHandlerConfig;

const convertView = createSafeHandler(
  config,
  async function* ({
    safeDb,
    workspaceId,
    params: { viewId },
    body: { targetType },
    recordAuditEvent,
    featureAccessSnapshot,
    session,
    user,
  }) {
    const avtAccessStatus = avtViewAccessStatus({
      snapshot: featureAccessSnapshot,
      organizationId: session.activeOrganizationId,
      userId: user.id,
    });
    if (targetType === "avt" && avtAccessStatus !== "available") {
      return Result.err(
        new HandlerError({ status: 404, message: "Not found" }),
      );
    }

    const view = yield* Result.await(
      resultTx(safeDb, async (tx) => {
        const existing = await lockWorkspaceView(tx, { workspaceId, viewId });

        if (!existing) {
          return Result.err(
            new HandlerError({ status: 404, message: "View not found" }),
          );
        }

        if (!isAvtLayoutVisible(existing.layout, avtAccessStatus)) {
          return Result.err(
            new HandlerError({ status: 404, message: "Not found" }),
          );
        }

        const existingLayout = normalizeDefaultViewLayout({
          layout: parseStoredViewLayout(existing.layout),
          name: existing.name,
        });
        if (existingLayout.type === targetType) {
          return Result.err(
            new HandlerError({
              status: 400,
              message: "View is already this layout type",
            }),
          );
        }

        const newLayout = convertLayout(existingLayout, targetType);

        const rejection = await rejectAvtLayout({
          tx,
          workspaceId,
          layout: newLayout,
          legalListsEnabled: isDeploymentFeatureEnabled("FEATURE_LEGAL_LISTS"),
          accessStatus: avtAccessStatus,
        });
        if (rejection !== null) {
          return Result.err(new HandlerError(avtLayoutErrorDetail(rejection)));
        }

        const converted = await tx
          .update(workspaceViews)
          .set({ layout: preserveUnknownFilters(existing.layout, newLayout) })
          .where(
            and(
              eq(workspaceViews.id, viewId),
              eq(workspaceViews.workspaceId, workspaceId),
            ),
          )
          .returning({ id: workspaceViews.id });
        if (converted.length === 0) {
          return panic("Locked view was not converted");
        }

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.VIEW,
          resourceId: viewId,
          changes: {
            layoutType: { old: existingLayout.type, new: targetType },
          },
          metadata: { reason: "convert" },
        });

        const count = unknownFilterCount(existing.layout);
        return Result.ok({
          ...(count > 0 && { unknownFilterCount: count }),
          version: 1 as const,
          id: existing.id,
          name: existing.name,
          layout: newLayout,
          position: existing.position,
          createdAt: existing.createdAt.toISOString(),
        });
      }),
    );

    broadcastWorkspaceResourceUpdated(
      workspaceId,
      resourceRef({ type: RESOURCE_TYPE.WORKSPACE_VIEW, id: viewId }),
    );

    return Result.ok(view);
  },
);

export default convertView;
