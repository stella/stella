import { Result } from "better-result";

import { moneyExportSchema } from "@stll/api-contract/billing-money";
import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { chunk as chunkItems } from "@stll/concurrency/chunk";
import { MoneyTotals, timeEntryAmount } from "@stll/money";
import { withBillingRead } from "@stll/permissions";
import { Temporal, todayFor } from "@stll/time";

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

type RenderTimesheetPdfOptions = TimeEntryExportData &
  Pick<TimeEntryExportHandlerProps, "query"> & { at: Temporal.Instant };

/**
 * Generates a minimal PDF timesheet report using raw PDF syntax.
 * This avoids adding a PDF generation dependency.
 */
export const renderTimesheetPdf = ({
  rows,
  userMap,
  timeZone,
  query,
  at,
}: RenderTimesheetPdfOptions): Uint8Array => {
  // Build text content for the PDF
  const dateRange =
    query.dateFrom && query.dateTo
      ? `${query.dateFrom} to ${query.dateTo}`
      : (query.dateFrom ?? query.dateTo ?? "All dates");

  const textLines: string[] = [
    "TIMESHEET REPORT",
    "",
    `Period: ${dateRange}`,
    `Generated: ${todayFor(timeZone, at).toString()}`,
    `Entries: ${rows.length}`,
    "",
    "-".repeat(80),
    "",
  ];

  let totalMinutes = 0;
  const totalAmountByCurrency = new MoneyTotals();

  for (const row of rows) {
    const userName = row.userId
      ? (userMap.get(row.userId) ?? "Unknown")
      : "Unknown";
    const hours = (row.billedMinutes / 60).toFixed(2);
    const rate = exportAmountText(row.rateAtEntry, row.currency);
    const amount = timeEntryAmount(row);

    // Total Hours must reconcile with the per-row billed hours and the
    // amount, which are both derived from billedMinutes; summing raw
    // durationMinutes here produced a total that did not match the lines.
    totalMinutes += row.billedMinutes;
    totalAmountByCurrency.add(row.currency, amount);

    textLines.push(`Date: ${row.dateWorked}  User: ${userName}`);
    textLines.push(
      `Duration: ${hours}h  Rate: ${row.currency} ${rate}/hr  Amount: ${row.currency} ${exportAmountText(amount, row.currency)}`,
    );
    textLines.push(
      `Activity group: ${row.activityGroup}  Status: ${row.status}  Billable: ${row.billable ? "Yes" : "No"}`,
    );

    // Truncate narrative for PDF
    const narrative =
      row.narrative.length > 120
        ? `${row.narrative.slice(0, 117)}...`
        : row.narrative;
    textLines.push(`Description: ${narrative}`);
    textLines.push("");
  }

  textLines.push("-".repeat(80));
  const totalHours = (totalMinutes / 60).toFixed(2);
  textLines.push(`Total Hours: ${totalHours}`);
  for (const { currency, amountCents } of totalAmountByCurrency.entries()) {
    textLines.push(
      `Total Amount: ${currency} ${exportAmountText(amountCents, currency)}`,
    );
  }

  return buildMinimalPdf(textLines);
};

export const exportPdfHandler = async ({
  at = Temporal.Now.instant(),
  ...props
}: TimeEntryExportHandlerProps) =>
  (await readTimeEntryExport(props)).map(
    (data): TimeEntryExportFile<Uint8Array> => ({
      body: renderTimesheetPdf({ ...data, query: props.query, at }),
      entryCount: data.rows.length,
    }),
  );

/**
 * Builds a minimal valid PDF from an array of text lines.
 * Uses Helvetica (built-in PDF font, no embedding needed).
 * All text is restricted to ASCII since Helvetica (Type1)
 * only supports WinAnsiEncoding; this also ensures
 * string.length === byte length for correct xref offsets.
 */
const buildMinimalPdf = (lines: readonly string[]): Uint8Array => {
  const enc = new TextEncoder();

  // Replace non-ASCII characters with '?' since Helvetica
  // cannot render them; keeps string length === byte length.
  const toAscii = (s: string) => s.replace(/[^\u0020-\u007E]/gu, "?");

  // Escape special PDF characters in text
  const escPdf = (s: string) =>
    toAscii(s)
      .replace(/\\/gu, "\\\\")
      .replace(/\(/gu, "\\(")
      .replace(/\)/gu, "\\)");

  // ~50 lines per page at 10pt with 14pt leading
  const linesPerPage = 50;
  const pages = chunkItems(lines, linesPerPage);
  if (pages.length === 0) {
    pages.push(["No data"]);
  }

  // Build PDF objects
  const objects: string[] = [];
  const offsets: number[] = [];

  // Object 1: Catalog
  objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");

  // Object 2: Pages
  const pageObjStartIdx = 3;
  const pageRefs = pages
    .map((_, i) => `${pageObjStartIdx + i * 2} 0 R`)
    .join(" ");
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageRefs}] /Count ${pages.length} >>\nendobj\n`,
  );

  // For each page: Page object + Content stream
  let objNum = 3;
  for (const pageLines of pages) {
    const pageObjNum = objNum;
    const streamObjNum = objNum + 1;

    // Build content stream
    let stream = "BT\n/F1 10 Tf\n";
    let y = 780;
    for (const line of pageLines) {
      stream += `1 0 0 1 36 ${y} Tm\n(${escPdf(line)}) Tj\n`;
      y -= 14;
    }
    stream += "ET\n";

    const streamBytes = enc.encode(stream);

    objects.push(
      `${pageObjNum} 0 obj\n` +
        "<< /Type /Page /Parent 2 0 R " +
        "/MediaBox [0 0 612 792] " +
        `/Contents ${streamObjNum} 0 R ` +
        "/Resources << /Font << /F1 " +
        "<< /Type /Font /Subtype /Type1 " +
        "/BaseFont /Helvetica >> >> >> >>\n" +
        "endobj\n",
    );

    objects.push(
      `${streamObjNum} 0 obj\n` +
        `<< /Length ${streamBytes.length} >>\n` +
        `stream\n${stream}endstream\n` +
        "endobj\n",
    );

    objNum += 2;
  }

  // Assemble PDF
  let pdf = "%PDF-1.4\n";
  for (const obj of objects) {
    offsets.push(pdf.length);
    pdf += obj;
  }

  const xrefOffset = pdf.length;
  const totalObjs = objects.length + 1; // +1 for object 0
  pdf += "xref\n";
  pdf += `0 ${totalObjs}\n`;
  pdf += "0000000000 65535 f \n";
  for (const off of offsets) {
    pdf += `${String(off).padStart(10, "0")} 00000 n \n`;
  }
  pdf += "trailer\n";
  pdf += `<< /Size ${totalObjs} /Root 1 0 R >>\n`;
  pdf += "startxref\n";
  pdf += `${xrefOffset}\n`;
  pdf += "%%EOF\n";

  return enc.encode(pdf);
};

const config = {
  effect: "write",
  moneyResponse: moneyExportSchema,
  responseMediaType: PDF_MIME_TYPE,
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.standard,
  contentDelivery: { type: "audited" },
  featureAccess: { featureId: "time-billing", type: "required" },
  description:
    "Render all of a matter's client time entries as one PDF timesheet report: one block per " +
    "entry plus total hours and totals per currency. Filter by date-worked " +
    "range, status, and work item. Returns PDF bytes; use " +
    "time-entries.csv.export to get the same entries as text.",
  permissions: withBillingRead({ timeEntry: ["approve"] }),
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "billing_admin",
    consumesServices: false,
  },
  access: "read",
  transport: {
    type: "file-response",
    response: { mediaTypes: [PDF_MIME_TYPE] as const },
    alternative: {
      type: "partial",
      // One sufficient call, not a sequence: `via` is an ordered list of calls
      // to make, and naming both exports here would tell a client to run the
      // second one for nothing. LEDES is named in the limitation as the other
      // single-call option.
      via: ["time-entries.csv.export"],
      limitation:
        "returns the same entries as CSV text (time-entries.ledes.export returns LEDES instead); the rendered PDF is not produced",
    },
  },
  query: timeEntryExportQuerySchema,
} satisfies WorkspaceHandlerConfig;

const exportPdf = createSafeHandler(
  config,
  async function* ({ query, recordAuditEvent, safeDb, session, workspaceId }) {
    return yield* deliverTimeEntryExport({
      safeDb,
      recordAuditEvent,
      workspaceId,
      format: "pdf",
      answer: async (body) => await Promise.resolve(Result.ok(body)),
      buildFile: async () =>
        await exportPdfHandler({
          workspaceId,
          organizationId: session.activeOrganizationId,
          query,
          safeDb,
        }),
    });
  },
);

export default exportPdf;
