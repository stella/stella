import { Result } from "better-result";
/**
 * Enqueue a view→report export.
 *
 * Validates the source view (must be a table view in this workspace), the
 * requested template (a deployment built-in or a stored `report`-kind org
 * template), and the row cap early so an oversized view rejects before any job
 * is queued. Inserts a `report_exports` row, records an
 * audit event, enqueues the background job, and returns the export id for the
 * frontend to poll.
 *
 * Ownership ids come from server-validated sources: `workspaceId` from the
 * SafeId path param, `requestedBy` from the session user. `viewId` and a stored
 * `templateId` come from the body but are validated against the workspace / org
 * (RLS) before use.
 */
import { eq } from "drizzle-orm";

import { reportExports } from "@/api/db/schema";
import { isReportRowCountOverCap } from "@/api/handlers/reports/build-report-data";
import { getBuiltinReportTemplate } from "@/api/handlers/reports/builtin-templates";
import {
  REPORT_EXPORT_PERMISSIONS,
  reportExportBodySchema,
  reportExportConsumesServices,
} from "@/api/handlers/reports/views/export-input";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  AVT_LAYOUT_FEATURE_ACCESS,
  avtViewAccessStatus,
  isAvtLayoutVisible,
} from "@/api/lib/auth/feature-access/view-eligibility";
import { workspaceParams } from "@/api/lib/custom-schema";
import { queryEntities } from "@/api/lib/entities/query-entities";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { extractLangFromRequest } from "@/api/lib/locale";
import {
  createModelActionAdmitter,
  modelActionRefusal,
} from "@/api/lib/rate-limit/model-action-admission";
import { enqueueReportExport } from "@/api/lib/report-export-enqueue";
import { excludedEntityKindsForView } from "@/api/lib/views";
import { parseStoredViewLayout } from "@/api/lib/views-schema";

const config = {
  effect: "write",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.standard,
  featureAccess: AVT_LAYOUT_FEATURE_ACCESS,
  description:
    "Start an asynchronous DOCX or PDF export of a matter view using a selected report template. Returns an export ID to poll.",
  permissions: REPORT_EXPORT_PERMISSIONS,
  mcp: {
    type: "capability",
    reason: "reporting_export",
    consumesServices: reportExportConsumesServices,
  },
  params: workspaceParams({}),
  body: reportExportBodySchema,
} satisfies WorkspaceHandlerConfig;

const exportViewReport = createSafeHandler(
  config,
  async function* ({
    safeDb,
    scopedDb,
    workspaceId,
    user,
    session,
    body,
    recordAuditEvent,
    request,
    featureAccessSnapshot,
  }) {
    const organizationId = session.activeOrganizationId;

    // Validate the built-in template ref before hitting the database.
    const templateRef = body.templateRef;
    if (
      templateRef.type === "builtin" &&
      !getBuiltinReportTemplate(templateRef.key)
    ) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: `Unknown built-in report template: ${templateRef.key}`,
        }),
      );
    }

    const validated = yield* Result.await(
      safeDb(async (tx) => {
        const view = await tx.query.workspaceViews.findFirst({
          where: {
            id: { eq: body.viewId },
            workspaceId: { eq: workspaceId },
          },
          columns: { id: true, layout: true },
        });
        if (!view) {
          return Result.err(
            new HandlerError({ status: 404, message: "View not found" }),
          );
        }
        if (
          !isAvtLayoutVisible(
            view.layout,
            avtViewAccessStatus({
              snapshot: featureAccessSnapshot,
              organizationId,
              userId: user.id,
            }),
          )
        ) {
          return Result.err(
            new HandlerError({ status: 404, message: "Not found" }),
          );
        }
        const layout = parseStoredViewLayout(view.layout);
        if (layout.type !== "table") {
          return Result.err(
            new HandlerError({
              status: 400,
              message: "Only table views can be exported to a report.",
            }),
          );
        }
        if (templateRef.type !== "builtin") {
          // RLS scopes this to the caller's organization.
          const template = await tx.query.templates.findFirst({
            where: { id: { eq: templateRef.templateId } },
            columns: { id: true, kind: true },
          });
          if (!template || template.kind !== "report") {
            return Result.err(
              new HandlerError({
                status: 400,
                message: "Report template not found.",
              }),
            );
          }
        }
        return Result.ok({ view, layout });
      }),
    );
    const { view, layout } = yield* validated;

    // +1 so a view exactly one over the cap is detected, never truncated.
    const cappedRowsResult = yield* Result.await(
      queryEntities({
        textMode: "full",
        safeDb,
        scope: { type: "matter", workspaceId },
        currentUserId: user.id,
        currentOrganizationId: organizationId,
        filters: layout.filters,
        sorts: layout.sorts,
        limit: LIMITS.reportExportMaxRows + 1,
        fieldMode: "visible",
        fieldIds: [],
        excludedKinds: excludedEntityKindsForView(layout.filters),
      }),
    );
    if (isReportRowCountOverCap(cappedRowsResult.entities.length)) {
      return Result.err(
        new HandlerError({
          status: 400,
          message:
            "This view has too many rows to export as a report; narrow its filters first.",
        }),
      );
    }

    // Resolved once and written to the row as well as the job, so a job the
    // queue loses can be rebuilt from the row alone.
    const format = body.format ?? "docx";
    const aiNarrative = body.aiNarrative ?? true;

    // A narrative export draws its one action here, before anything is
    // queued; the worker runs on a background slot. A deterministic export
    // calls no model and draws none.
    if (aiNarrative) {
      const admitted = await createModelActionAdmitter({
        organizationId,
        userId: user.id,
        organizationStateDb: scopedDb,
        actionKind: "report-export.start",
      })(async ({ admission }) => await Promise.resolve(admission));
      if (Result.isError(admitted)) {
        return Result.err(modelActionRefusal(admitted.error));
      }
    }

    const exportId = yield* Result.await(
      safeDb(async (tx) => {
        const [inserted] = await tx
          .insert(reportExports)
          .values({
            workspaceId,
            requestedBy: user.id,
            templateRef: body.templateRef,
            viewId: view.id,
            layout,
            mode: body.mode,
            format,
            aiNarrative,
            notificationLang: extractLangFromRequest(request),
            notificationStatus: "pending",
            status: "queued",
          })
          .returning({ id: reportExports.id });

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.EXECUTE,
          resourceType: AUDIT_RESOURCE_TYPE.REPORT_EXPORT,
          resourceId: inserted?.id ?? "",
          metadata: {
            mode: body.mode,
            templateType: body.templateRef.type,
          },
        });

        return inserted?.id ?? null;
      }),
    );

    if (!exportId) {
      return Result.err(
        new HandlerError({
          status: 500,
          message: "Failed to create the export record.",
        }),
      );
    }

    const enqueued = await Result.tryPromise({
      try: async () =>
        await enqueueReportExport({
          exportId,
          workspaceId,
          organizationId,
          userId: user.id,
          format,
          aiNarrative,
        }),
      catch: (cause) => cause,
    });
    if (Result.isError(enqueued)) {
      // Mark the row failed so a never-enqueued export cannot sit "queued"
      // forever; the status endpoint then surfaces the failure.
      yield* Result.await(
        safeDb(async (tx) => {
          // audit: skip — status bookkeeping on the export row audited at insert.
          await tx
            .update(reportExports)
            .set({
              status: "failed",
              error: "Failed to enqueue the export.",
              // The request returns this failure directly; do not send a
              // redundant background notification for work that never queued.
              notificationStatus: "suppressed",
            })
            .where(eq(reportExports.id, exportId));
        }),
      );
      return Result.err(
        new HandlerError({
          status: 500,
          message: "Failed to enqueue the report export.",
          cause: enqueued.error,
        }),
      );
    }

    return Result.ok({ exportId });
  },
);

export default exportViewReport;
