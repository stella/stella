import { moneyExportSchema } from "@stll/api-contract/billing-money";
import { CSV_MIME_TYPE } from "@stll/api-contract/mime-types";
import { timeEntryAmount } from "@stll/money";
import { withBillingRead } from "@stll/permissions";

import {
  deliverTimeEntryExport,
  readTimeEntryExport,
  timeEntryExportQuerySchema,
} from "@/api/handlers/time-entries/export-query";
import type {
  TimeEntryExportData,
  TimeEntryExportFile,
  TimeEntryExportHandlerProps,
} from "@/api/handlers/time-entries/export-query";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { exportAmountText } from "@/api/lib/billing/export-amount";
import { escapeCSV } from "@/api/lib/csv";
import { deliveryRights } from "@/api/lib/file-delivery/grant";
import { answerTextFile } from "@/api/lib/file-delivery/text-file";

type RenderTimeEntryCsvOptions = Pick<TimeEntryExportData, "rows" | "userMap"> &
  Pick<TimeEntryExportHandlerProps, "workspaceId">;

const renderTimeEntryCsv = ({
  rows,
  userMap,
  workspaceId,
}: RenderTimeEntryCsvOptions): string => {
  const headers = [
    "Date",
    "User",
    "Matter ID",
    "Activity Group",
    "Work Item ID",
    "Duration (min)",
    "Billed (min)",
    "Rate",
    "Currency",
    "Amount",
    "Billable",
    "Status",
    "Task Code",
    "Activity Code",
    "Narrative",
    "Invoice Narrative",
  ];

  const csvRows = [headers.join(",")];

  for (const row of rows) {
    const amount = timeEntryAmount(row);
    csvRows.push(
      [
        escapeCSV(row.dateWorked),
        escapeCSV(row.userId ? (userMap.get(row.userId) ?? "") : ""),
        escapeCSV(workspaceId),
        escapeCSV(row.activityGroup),
        escapeCSV(row.workItemId ?? ""),
        String(row.durationMinutes),
        String(row.billedMinutes),
        exportAmountText(row.rateAtEntry, row.currency),
        escapeCSV(row.currency),
        exportAmountText(amount, row.currency),
        row.billable ? "Yes" : "No",
        escapeCSV(row.status),
        escapeCSV(row.taskCode ?? ""),
        escapeCSV(row.activityCode ?? ""),
        escapeCSV(row.narrative),
        escapeCSV(row.invoiceNarrative ?? ""),
      ].join(","),
    );
  }

  return csvRows.join("\n");
};

export const exportCsvHandler = async (props: TimeEntryExportHandlerProps) =>
  (await readTimeEntryExport(props)).map(
    ({ rows, userMap }): TimeEntryExportFile<string> => ({
      body: renderTimeEntryCsv({
        rows,
        userMap,
        workspaceId: props.workspaceId,
      }),
      entryCount: rows.length,
    }),
  );

const config = {
  effect: "write",
  moneyResponse: moneyExportSchema,
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.standard,
  contentDelivery: { type: "audited" },
  featureAccess: { featureId: "time-billing", type: "required" },
  description:
    "Export all of a matter's client time entries as CSV text, one row per entry with " +
    "date, timekeeper name, activity group, work item, minutes, rate, amount, billable flag, " +
    "status, task and activity codes, and narratives. Filter by date-worked " +
    "range, status, and work item. Unlike the LEDES export this includes " +
    "non-billable and written-off entries. " +
    "Over MCP, a large file arrives as a temporary download link.",
  permissions: withBillingRead({ timeEntry: ["approve"] }),
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "billing_admin",
    consumesServices: false,
  },
  access: "read",
  query: timeEntryExportQuerySchema,
} satisfies WorkspaceHandlerConfig;

const exportCsv = createSafeHandler(
  config,
  async function* ({
    carryTextFile,
    query,
    recordAuditEvent,
    safeDb,
    session,
    workspaceId,
  }) {
    return yield* deliverTimeEntryExport({
      safeDb,
      recordAuditEvent,
      workspaceId,
      format: "csv",
      answer: async (text) =>
        await answerTextFile(carryTextFile, {
          text,
          fileName: "time-entries.csv",
          contentType: CSV_MIME_TYPE,
          rights: deliveryRights(config, "time-entries.csv.export"),
          workspaceId,
        }),
      buildFile: async () =>
        await exportCsvHandler({
          workspaceId,
          organizationId: session.activeOrganizationId,
          query,
          safeDb,
        }),
    });
  },
);

export default exportCsv;
