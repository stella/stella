import { panic, Result } from "better-result";
import * as v from "valibot";

import { DOCX_MIME_TYPE, XLSX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { pushEach } from "@stll/collections";
import { chunk as chunkItems } from "@stll/concurrency/chunk";

import type { JustificationContent } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { env } from "@/api/env";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  AVT_LAYOUT_FEATURE_ACCESS,
  avtViewAccessStatus,
  isAvtLayoutVisible,
} from "@/api/lib/auth/feature-access/view-eligibility";
// oxlint-disable-next-line no-restricted-imports -- export boundary: brands field ids returned by queryEntities (server-validated, workspace-scoped) to re-hydrate their justifications from Postgres
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { boundedAll } from "@/api/lib/db/bounded-all";
import { queryEntities } from "@/api/lib/entities/query-entities";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { extractFormattingLocale } from "@/api/lib/locale";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";
import { secureDocumentResponse } from "@/api/lib/secure-document-response";
import { excludedEntityKindsForView } from "@/api/lib/views";
import { parseStoredViewLayout } from "@/api/lib/views-schema";
import { buildExportColumns } from "@/api/lib/views/export-columns";
import {
  buildCsvExport,
  buildDocxExport,
  buildExportTable,
  buildXlsxExport,
} from "@/api/lib/views/table-export";
import type { ExportLinkContext } from "@/api/lib/views/table-export";

// Postgres caps bound parameters per statement; chunk the justification
// lookup so an export at the row ceiling cannot overflow a single `IN (...)`.
const JUSTIFICATION_FIELD_ID_BATCH = 1000;

const formatExportBody = async (
  format: "csv" | "docx" | "xlsx",
  table: ReturnType<typeof buildExportTable>,
  exportName: string,
): Promise<{ body: string | ArrayBuffer; contentType: string }> => {
  switch (format) {
    case "csv":
      return {
        body: buildCsvExport(table),
        contentType: "text/csv; charset=utf-8",
      };
    case "docx":
      return {
        body: await buildDocxExport(table),
        contentType: DOCX_MIME_TYPE,
      };
    case "xlsx":
      return {
        body: await buildXlsxExport({ ...table, worksheetName: exportName }),
        contentType: XLSX_MIME_TYPE,
      };
    default: {
      format satisfies never;
      return panic("Unhandled table export format");
    }
  }
};

const incompleteExportError = ({
  windowRows,
  entities,
}: {
  windowRows: readonly unknown[];
  entities: readonly unknown[];
}): HandlerError | null => {
  // Check the selected window first. A document can disappear between
  // selecting matching IDs and loading their fields.
  if (windowRows.length > LIMITS.exportRowLimit) {
    return new HandlerError({
      status: 413,
      code: "too_many_entries",
      message: `The export exceeds ${LIMITS.exportRowLimit} rows. Narrow the filters and try again.`,
    });
  }
  if (entities.length !== windowRows.length) {
    return new HandlerError({
      status: 409,
      code: "source_changed",
      message:
        "The rows changed during export. Refresh the view and try again.",
    });
  }
  return null;
};

const config = {
  effect: "write",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.standard,
  contentDelivery: { type: "audited" },
  description:
    "Export one view's rows as a file in CSV, XLSX, or DOCX, using the " +
    "columns, filters, and ordering the view defines. Returns the file " +
    "bytes; views.list describes a view but never its rows.",
  featureAccess: AVT_LAYOUT_FEATURE_ACCESS,
  permissions: { workspace: ["read"] },
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "workspace_schema",
    consumesServices: false,
  },
  access: "read",
  transport: {
    type: "file-response",
    response: {
      mediaTypes: [
        "text/csv; charset=utf-8",
        XLSX_MIME_TYPE,
        DOCX_MIME_TYPE,
      ] as const,
    },
    alternative: {
      type: "none",
      reason:
        "no capability returns a view's rendered row set; views.list describes the view, not its rows",
    },
  },
  params: workspaceParams({ viewId: resourceIdSchema("workspaceView") }),
  query: v.object({ format: v.picklist(["csv", "xlsx", "docx"]) }),
} satisfies WorkspaceHandlerConfig;

const readTableProperties = async (
  tx: Transaction,
  workspaceId: SafeId<"workspace">,
) =>
  await boundedAll({
    invariant: "LIMITS.propertiesCount (handlers/properties/create.ts)",
    max: LIMITS.propertiesCount,
    table: "properties",
    query: (limit) =>
      tx.query.properties.findMany({
        where: { workspaceId: { eq: workspaceId } },
        columns: {
          id: true,
          name: true,
          tool: true,
        },
        orderBy: { createdAt: "asc" },
        limit,
      }),
  });

type FieldJustificationsOptions = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  fieldIds: SafeId<"field">[];
};

const readFieldJustifications = async ({
  tx,
  workspaceId,
  fieldIds,
}: FieldJustificationsOptions) =>
  await boundedAll({
    invariant: "justifications_field_id_key: one justification per field",
    max: fieldIds.length,
    table: "justifications",
    query: (limit) =>
      tx.query.justifications.findMany({
        where: {
          workspaceId: { eq: workspaceId },
          fieldId: { in: fieldIds },
        },
        columns: { fieldId: true, content: true },
        limit,
      }),
  });

const exportTableView = createSafeHandler(
  config,
  async function* ({
    safeDb,
    workspaceId,
    user,
    session,
    request,
    recordAuditEvent,
    featureAccessSnapshot,
    params: { viewId },
    query,
  }) {
    const avtAccessStatus = avtViewAccessStatus({
      snapshot: featureAccessSnapshot,
      organizationId: session.activeOrganizationId,
      userId: user.id,
    });
    const loaded = yield* Result.await(
      safeDb(async (tx) => {
        const view = await tx.query.workspaceViews.findFirst({
          where: {
            id: { eq: viewId },
            workspaceId: { eq: workspaceId },
          },
          columns: {
            id: true,
            name: true,
            layout: true,
          },
        });
        if (!view) {
          return { status: "not-found" as const };
        }
        if (!isAvtLayoutVisible(view.layout, avtAccessStatus)) {
          return { status: "hidden" as const };
        }
        const layout = parseStoredViewLayout(view.layout);
        if (layout.type !== "table") {
          return { status: "not-table" as const };
        }
        const workspace = await tx.query.workspaces.findFirst({
          where: { id: { eq: workspaceId } },
          columns: { name: true },
        });
        const properties = await readTableProperties(tx, workspaceId);
        return {
          status: "ok" as const,
          view,
          layout,
          workspace,
          properties,
        };
      }),
    );

    switch (loaded.status) {
      case "not-found":
        return Result.err(
          new HandlerError({ status: 404, message: "View not found" }),
        );
      case "hidden":
        return Result.err(
          new HandlerError({ status: 404, message: "Not found" }),
        );
      case "not-table":
        return Result.err(
          new HandlerError({
            status: 400,
            message: "Only table views can be exported",
          }),
        );
      case "ok":
        break;
      default: {
        loaded satisfies never;
        panic("Unhandled table export load status");
      }
    }
    const { view, layout, workspace, properties } = loaded;

    const columns = buildExportColumns(layout, properties);
    const propertyColumns = columns.filter(
      (column) => column.type === "property",
    );
    // Verdict properties have no column of their own, but their field values
    // are merged into the paired ASK cell, so they must still be fetched.
    const loadedPropertyIds = new Set<string>();
    for (const column of propertyColumns) {
      loadedPropertyIds.add(column.propertyId);
      if (column.verdictPropertyId) {
        loadedPropertyIds.add(column.verdictPropertyId);
      }
    }
    const fieldIds = properties.flatMap((property) =>
      loadedPropertyIds.has(property.id) ? [property.id] : [],
    );

    // Export the same persisted table shape the user sees: visible
    // columns in saved order, saved filters/sorts, and visible field
    // values only. Purely visual client state such as column pixel
    // widths or content wrapping does not affect cell values.
    const queryResult = yield* Result.await(
      queryEntities({
        textMode: "full",
        safeDb,
        scope: { type: "matter", workspaceId },
        currentUserId: user.id,
        currentOrganizationId: session.activeOrganizationId,
        filters: layout.filters,
        sorts: layout.sorts,
        // One extra match distinguishes an exact fit from an incomplete file.
        limit: LIMITS.exportRowLimit + 1,
        fieldMode: "visible",
        fieldIds,
        excludedKinds: excludedEntityKindsForView(layout.filters),
      }),
    );

    const refusal = incompleteExportError(queryResult);
    if (refusal) {
      return Result.err(refusal);
    }

    // Each annotated cell takes its note from one property's field
    // justification: the verdict's rationale for a merged position, otherwise
    // the AI extraction's own reasoning/citations.
    const commentPropertyIds = new Set<string>();
    for (const column of propertyColumns) {
      if (column.commentPropertyId) {
        commentPropertyIds.add(column.commentPropertyId);
      }
    }
    const commentFieldIds: SafeId<"field">[] = [];
    if (commentPropertyIds.size > 0) {
      for (const entity of queryResult.entities) {
        for (const field of entity.fields) {
          if (commentPropertyIds.has(field.propertyId)) {
            commentFieldIds.push(toSafeId<"field">(field.id));
          }
        }
      }
    }

    const justificationByFieldId = new Map<string, JustificationContent>();
    if (commentFieldIds.length > 0) {
      const justificationRows = yield* Result.await(
        safeDb(async (tx) => {
          const rows: { fieldId: string; content: JustificationContent }[] = [];
          for (const fieldIdBatch of chunkItems(
            commentFieldIds,
            JUSTIFICATION_FIELD_ID_BATCH,
          )) {
            pushEach(
              rows,
              await readFieldJustifications({
                tx,
                workspaceId,
                fieldIds: fieldIdBatch,
              }),
            );
          }
          return rows;
        }),
      );
      for (const row of justificationRows) {
        justificationByFieldId.set(row.fieldId, row.content);
      }
    }

    const locale = extractFormattingLocale(request);
    const link: ExportLinkContext = {
      baseUrl: env.FRONTEND_URL.replace(/\/$/u, ""),
      workspaceId,
      viewId,
    };
    const table = buildExportTable(columns, queryResult.entities, locale, {
      link,
      justificationByFieldId,
    });
    const exportName = workspace?.name ?? view.name;
    const { body, contentType } = await formatExportBody(
      query.format,
      table,
      exportName,
    );
    const filename = sanitizeFilename(`${exportName}.${query.format}`);

    yield* Result.await(
      safeDb(async (tx) => {
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.DOWNLOAD,
          resourceType: AUDIT_RESOURCE_TYPE.VIEW,
          resourceId: view.id,
          metadata: {
            format: query.format,
            rowCount: table.rows.length,
          },
        });
      }),
    );

    return Result.ok(
      secureDocumentResponse({
        body,
        contentType,
        disposition: "attachment",
        fileName: filename,
      }),
    );
  },
);

export default exportTableView;
