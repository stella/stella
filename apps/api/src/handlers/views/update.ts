import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import {
  RESOURCE_TYPE,
  resourceRef,
  VIEW_FILTERS_MAX,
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
import { hasMemberPermission } from "@/api/lib/permission-authorization";
import { broadcastWorkspaceResourceUpdated } from "@/api/lib/resource-realtime";
import type { ViewLayout } from "@/api/lib/views-schema";
import {
  applyViewLayoutPatch,
  parseStoredViewLayout,
  preserveUnknownFilters,
  tUpdateViewBodySchema,
  unknownFilterCount,
  withoutUnknownFilters,
} from "@/api/lib/views-schema";
import { resolveTemplateProperties } from "@/api/lib/views/template-properties";
import {
  cleanStalePropertyIds,
  hasDuplicateSorts,
  hasMultipleKindFilters,
} from "@/api/lib/views/utils";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Send removeUnknownFilters alone to discard only filters this version cannot apply. " +
    "Rename one view of a matter or change parts of its layout. Send the " +
    "layout's current type and the parts to change, each whole; a part left " +
    "out keeps its value and null clears an optional one. The layout type " +
    "cannot change here, use views.convert for that; duplicate sorts and " +
    "multiple kind filters are refused, columns the new layout needs are " +
    "created when your role may create columns, and references to deleted " +
    "columns are dropped.",
  featureAccess: AVT_LAYOUT_FEATURE_ACCESS,
  permissions: { view: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "workspace_schema",
    consumesServices: false,
  },
  params: workspaceParams({ viewId: resourceIdSchema("workspaceView") }),
  body: tUpdateViewBodySchema,
} satisfies WorkspaceHandlerConfig;

const updateView = createSafeHandler(
  config,
  async function* ({
    safeDb,
    workspaceId,
    memberRole,
    params: { viewId },
    body,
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
    if (body.layout?.type === "avt" && avtAccessStatus !== "available") {
      return Result.err(
        new HandlerError({ status: 404, message: "Not found" }),
      );
    }

    const outcome = yield* Result.await(
      resultTx(
        safeDb,
        async (
          tx,
        ): Promise<
          Result<{ type: "unchanged" } | { type: "updated" }, HandlerError>
        > => {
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

          let parsedLayout: ViewLayout | undefined;
          if (body.layout !== undefined) {
            const existingLayout = parseStoredViewLayout(existing.layout);
            if (existingLayout.type !== body.layout.type) {
              return Result.err(
                new HandlerError({
                  status: 400,
                  message: "Cannot change view type",
                }),
              );
            }
            // The row is locked, so parts changed since the caller read the
            // view are in the layout this patch applies to.
            parsedLayout = applyViewLayoutPatch(existingLayout, body.layout);

            if (
              body.layout.filters !== undefined &&
              parsedLayout.filters.length +
                unknownFilterCount(existing.layout) >
                VIEW_FILTERS_MAX
            ) {
              return Result.err(
                new HandlerError({
                  status: 400,
                  code: "validation_error",
                  issues: [
                    {
                      path: "layout.filters",
                      message: `At most ${String(VIEW_FILTERS_MAX)} filters, including unapplied filters. Reduce the number of filters and try again.`,
                    },
                  ],
                  message: "Too many view filters",
                }),
              );
            }
            if (hasDuplicateSorts(parsedLayout.sorts)) {
              return Result.err(
                new HandlerError({
                  status: 400,
                  message: "Duplicate sort property",
                }),
              );
            }
            if (hasMultipleKindFilters(parsedLayout.filters)) {
              return Result.err(
                new HandlerError({
                  status: 400,
                  message: "Multiple kind filters",
                }),
              );
            }
          }

          const removeCount =
            body.removeUnknownFilters === true
              ? unknownFilterCount(existing.layout)
              : 0;
          const updates: Partial<{ name: string; layout: ViewLayout }> = {};
          if (body.name !== undefined) {
            updates.name = body.name;
          }
          if (removeCount > 0) {
            updates.layout = withoutUnknownFilters(existing.layout);
          }
          if (parsedLayout !== undefined) {
            updates.layout = parsedLayout;
          }

          if (Object.keys(updates).length === 0) {
            return Result.ok({ type: "unchanged" } as const);
          }

          if (parsedLayout !== undefined) {
            const rejection = await rejectAvtLayout({
              tx,
              workspaceId,
              layout: parsedLayout,
              legalListsEnabled: isDeploymentFeatureEnabled(
                "FEATURE_LEGAL_LISTS",
              ),
              accessStatus: avtAccessStatus,
            });
            if (rejection !== null) {
              return Result.err(
                new HandlerError(avtLayoutErrorDetail(rejection)),
              );
            }

            const resolvedTemplateProperties = await resolveTemplateProperties({
              tx,
              workspaceId,
              layout: parsedLayout,
              templateProperties: body.templateProperties,
              canCreateProperties: hasMemberPermission(memberRole, {
                property: ["create"],
              }),
              recordAuditEvent,
            });
            if (resolvedTemplateProperties.isErr()) {
              return Result.err(resolvedTemplateProperties.error);
            }

            cleanStalePropertyIds(
              parsedLayout,
              resolvedTemplateProperties.value.propertyIds,
            );
            updates.layout = parsedLayout;
          }

          await tx
            .update(workspaceViews)
            .set(
              updates.layout === undefined || removeCount > 0
                ? updates
                : {
                    ...updates,
                    layout: preserveUnknownFilters(
                      existing.layout,
                      updates.layout,
                    ),
                  },
            )
            .where(
              and(
                eq(workspaceViews.id, viewId),
                eq(workspaceViews.workspaceId, workspaceId),
              ),
            );

          const changes: Record<string, { old: unknown; new: unknown }> = {};
          if (updates.name !== undefined) {
            changes["name"] = { old: existing.name, new: updates.name };
          }
          if (removeCount > 0) {
            changes["unknownFilterCount"] = { old: removeCount, new: 0 };
          } else if (updates.layout !== undefined) {
            changes["layout"] = {
              old: parseStoredViewLayout(existing.layout),
              new: updates.layout,
            };
          }

          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.VIEW,
            resourceId: viewId,
            changes,
          });
          return Result.ok({ type: "updated" } as const);
        },
      ),
    );

    if (outcome.type === "unchanged") {
      return Result.ok({});
    }

    broadcastWorkspaceResourceUpdated(
      workspaceId,
      resourceRef({ type: RESOURCE_TYPE.WORKSPACE_VIEW, id: viewId }),
    );

    return Result.ok({});
  },
);

export default updateView;
