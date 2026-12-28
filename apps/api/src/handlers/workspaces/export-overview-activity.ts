import { Result } from "better-result";
import * as v from "valibot";

import type { MatterActivityFilters } from "@stll/api-contract/matter-activity";
import { escapeCSV } from "@stll/spreadsheet/csv";
import { Temporal } from "@stll/time";

import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { readLinkedDecisionNames } from "@/api/lib/case-law/linked-decision-names";
import { LIMITS } from "@/api/lib/limits";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";
import { secureDocumentResponse } from "@/api/lib/secure-document-response";

import {
  matterActivityFilterQueryProperties,
  toMatterActivityFilters,
} from "./matter-activity-query";
import { activityDetailText } from "./read-overview-activity.logic";
import { readOverviewActivityExport } from "./read-overview-activity.query";
import type { MatterActivityItem } from "./read-overview-activity.query";

const MATTER_ACTIVITY_EXPORT_FORMATS = ["csv", "json"] as const;
type MatterActivityExportFormat =
  (typeof MATTER_ACTIVITY_EXPORT_FORMATS)[number];

const config = {
  effect: "write",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.standard,
  contentDelivery: { type: "audited" },
  permissions: { workspace: ["read"] },
  mcp: { type: "internal", reason: "ui_navigation_state" },
  access: "read",
  encodeJsonFile: (payload: {
    version: 1;
    exportedAt: string;
    filters: MatterActivityFilters;
    items: readonly MatterActivityItem[];
  }) => JSON.stringify(payload),
  transport: {
    type: "file-response",
    response: {
      mediaTypes: [
        "text/csv; charset=utf-8",
        "application/json; charset=utf-8",
      ] as const,
    },
    alternative: {
      type: "none",
      reason:
        "no capability returns the matter's complete filtered activity history",
    },
  },
  query: v.object({
    ...matterActivityFilterQueryProperties,
    format: v.picklist([...MATTER_ACTIVITY_EXPORT_FORMATS]),
  }),
} satisfies WorkspaceHandlerConfig;

const matterActivityCsv = (items: readonly MatterActivityItem[]): string => {
  const rows = [
    [
      "Time",
      "Actor",
      "Actor type",
      "Action",
      "Detail",
      "Category",
      "Target type",
      "Target",
      "Origin",
      "Run ID",
      "Event ID",
    ].join(","),
  ];

  for (const item of items) {
    rows.push(
      [
        item.activityAt,
        item.performer.name ?? "",
        item.performer.type,
        item.action,
        activityDetailText(item.detail),
        item.category,
        item.target.kind,
        item.target.name ?? "",
        [item.trigger.type, item.trigger.source].filter(Boolean).join(":"),
        item.runId ?? "",
        item.id,
      ]
        .map(escapeCSV)
        .join(","),
    );
  }

  return `${rows.join("\r\n")}\r\n`;
};

const exportOverviewActivity = createSafeHandler(
  config,
  async function* ({
    query,
    recordAuditEvent,
    safeDb,
    session,
    workspaceId,
    user,
    featureAccessSnapshot,
  }) {
    const filters = toMatterActivityFilters(query);
    const items = yield* Result.await(
      readOverviewActivityExport({
        filters,
        cap: LIMITS.exportRowLimit,
        organizationId: session.activeOrganizationId,
        userId: user.id,
        featureAccessSnapshot,
        readDecisionNames: readLinkedDecisionNames,
        safeDb,
        workspaceId,
      }),
    );

    yield* Result.await(
      safeDb(async (tx) => {
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.DOWNLOAD,
          resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
          resourceId: workspaceId,
          metadata: { format: query.format, rowCount: items.length },
        });
      }),
    );

    return Result.ok(
      matterActivityExportResponse({
        exportedAt: Temporal.Now.instant().toString({
          fractionalSecondDigits: 3,
        }),
        filters,
        format: query.format,
        items,
      }),
    );
  },
);

const matterActivityExportResponse = ({
  exportedAt,
  filters,
  format,
  items,
}: {
  exportedAt: string;
  filters: MatterActivityFilters;
  format: MatterActivityExportFormat;
  items: readonly MatterActivityItem[];
}): Response =>
  secureDocumentResponse({
    body:
      format === "csv"
        ? matterActivityCsv(items)
        : config.encodeJsonFile({ version: 1, exportedAt, filters, items }),
    contentType:
      format === "csv"
        ? "text/csv; charset=utf-8"
        : "application/json; charset=utf-8",
    disposition: "attachment",
    fileName: sanitizeFilename(`matter-activity.${format}`),
  });

export default exportOverviewActivity;
