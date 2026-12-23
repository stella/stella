import * as v from "valibot";

import type { MatterActivityFilters } from "@stll/api-contract/matter-activity";
import { Temporal } from "@stll/time";

import type { Transaction } from "@/api/db/types";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { escapeCSV } from "@/api/lib/csv";
import { readableMattersOfMember } from "@/api/lib/db/member-authority";
import { deliverLogExport } from "@/api/lib/log-export/deliver";
import type { LogExportDependencies } from "@/api/lib/log-export/deliver";
import {
  logExportCursorSchema,
  logExportPartSchema,
} from "@/api/lib/log-export/part";

import {
  matterActivityFilterQueryProperties,
  toMatterActivityFilters,
} from "./matter-activity-query";
import { activityDetailText } from "./read-overview-activity.logic";
import { walkOverviewActivity } from "./read-overview-activity.query";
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
  query: v.object({
    ...matterActivityFilterQueryProperties,
    cursor: logExportCursorSchema,
    format: v.picklist([...MATTER_ACTIVITY_EXPORT_FORMATS]),
    part: logExportPartSchema,
  }),
} satisfies WorkspaceHandlerConfig;

const CSV_LINE_END = "\r\n";

const CSV_HEADER = [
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
].join(",");

const csvLine = (item: MatterActivityItem): string =>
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
    .join(",");

const activityFile = (
  format: MatterActivityExportFormat,
  filters: MatterActivityFilters,
) => {
  if (format === "csv") {
    return {
      contentType: "text/csv; charset=utf-8",
      opening: `${CSV_HEADER}${CSV_LINE_END}`,
      page: (items: readonly MatterActivityItem[]) =>
        items.map((item) => `${csvLine(item)}${CSV_LINE_END}`).join(""),
      closing: "",
    };
  }
  const exportedAt = Temporal.Now.instant().toString({
    fractionalSecondDigits: 3,
  });
  return {
    contentType: "application/json; charset=utf-8",
    opening: `{"version":1,"exportedAt":${JSON.stringify(exportedAt)},"filters":${JSON.stringify(filters)},"items":[`,
    page: (items: readonly MatterActivityItem[], offset: number) =>
      items
        .map(
          (item, index) =>
            `${offset + index === 0 ? "" : ","}${JSON.stringify(item)}`,
        )
        .join(""),
    closing: "]}",
  };
};

export const createExportOverviewActivity = (
  dependencies: LogExportDependencies = {},
) =>
  createSafeHandler(
    config,
    async function* ({
      query: { cursor, format, part = 1, ...filterQuery },
      recordAuditEvent,
      request,
      safeDb,
      session,
      workspaceId,
      user,
      featureAccessSnapshot,
    }) {
      const organizationId = session.activeOrganizationId;
      const filters = toMatterActivityFilters(filterQuery);
      const mayRead = async (tx: Transaction) =>
        (
          await readableMattersOfMember({
            db: tx,
            organizationId,
            userId: user.id,
            permissions: config.permissions,
            workspaceIds: [workspaceId],
          })
        ).has(workspaceId);
      return yield* deliverLogExport<MatterActivityItem>({
        safeDb,
        recordAuditEvent,
        organizationId,
        workspaceId,
        userId: user.id,
        session,
        resource: {
          resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
          resourceId: workspaceId,
        },
        content: "matter_activity",
        format,
        part,
        file: activityFile(format, filters),
        walk: async (pages) =>
          await walkOverviewActivity({
            ...pages,
            cursor,
            featureAccessSnapshot,
            filters,
            organizationId,
            userId: user.id,
            workspaceId,
          }),
        mayRead,
        mayReceive: mayRead,
        signal: request.signal,
        dependencies,
      });
    },
  );

const exportOverviewActivity = createExportOverviewActivity();

export default exportOverviewActivity;
