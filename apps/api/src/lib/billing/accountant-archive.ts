import { panic, Result } from "better-result";

import type {
  InvoiceReport,
  InvoiceReportFormat,
} from "@stll/api-contract/invoice-report";
import { ZipArchive } from "@stll/docx-core/zip";
import type {
  InvoiceExportRecord,
  InvoiceTableLanguage,
} from "@stll/invoicing";
import { escapeCSV } from "@stll/spreadsheet/csv";

import { headOf } from "@/api/lib/chat/text-head";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  fileNameWithExtension,
  sanitizeFilename,
} from "@/api/lib/sanitize-filename";

import { exportAmountText } from "./export-amount";
import {
  buildInvoiceExportFile,
  type InvoiceExportFile,
} from "./invoice-export-file";

const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
/** How much of a seller's name or an invoice number a path in the ZIP takes. */
const NAME_PART_MAX_CHARS = 48;

const csv = (rows: readonly string[][]) =>
  new TextEncoder().encode(
    rows.map((row) => `${row.map(escapeCSV).join(",")}\r\n`).join(""),
  );

const tooLarge = () =>
  Result.err(
    new HandlerError({
      status: 413,
      code: "invoice_report_archive_too_large",
      hint: "Export individual matters separately with invoices.export.",
      message: "The accountant archive exceeds 64 MiB",
    }),
  );

const SUMMARY_COLUMNS = [
  "month",
  "basis",
  "folder",
  "seller",
  "currency",
  "issued",
  "advances",
  "credits",
  "vat",
  "received",
  "refunded",
  "outstanding_current",
];

type AccountantArchiveOptions = {
  report: InvoiceReport;
  records: readonly InvoiceExportRecord[];
  format: InvoiceReportFormat;
  lang: InvoiceTableLanguage;
  renderPdf: (id: string) => Promise<Result<Uint8Array, HandlerError>>;
};

export const buildAccountantArchive = async ({
  report,
  records,
  format,
  lang,
  renderPdf,
}: AccountantArchiveOptions): Promise<
  Result<InvoiceExportFile, HandlerError>
> => {
  const zip = new ZipArchive();
  let bytes = 0;
  const add = (path: string, data: Uint8Array) => {
    bytes += data.byteLength;
    if (bytes > MAX_ARCHIVE_BYTES) {
      return false;
    }
    zip.set(path, data);
    return true;
  };
  const byId = new Map(records.map((record) => [record.id, record]));
  const summary = [SUMMARY_COLUMNS];
  for (const [index, group] of report.groups.entries()) {
    const {
      sellerName,
      currency,
      documents,
      payments,
      legacySettlements,
      vatBreakdown,
    } = group;
    const amount = (minor: number) => exportAmountText(minor, currency);
    // Ordinals keep sanitized names unique even on case-insensitive filesystems.
    const folder = sanitizeFilename(
      `${index + 1}-${headOf(sellerName, NAME_PART_MAX_CHARS)}-${currency}`,
    );
    summary.push([
      report.month,
      report.basis,
      folder,
      sellerName,
      currency,
      amount(group.issued),
      amount(group.advances),
      amount(group.credits),
      amount(group.vat),
      amount(group.received),
      amount(group.refunded),
      amount(group.outstanding),
    ]);
    const excessRows = [["file", "number", "currency", "excess_current"]];
    const documentRows = [
      [
        "file",
        "number",
        "type",
        "issue_date",
        "taxable_supply_date",
        "currency",
        "gross",
        "vat",
        "outstanding_current",
      ],
    ];
    if (format !== "none" && documents.length > 0) {
      const file = await buildInvoiceExportFile({
        format,
        lang,
        packageId: `stella-${index + 1}-${report.revision}`,
        records: documents.map(
          ({ id }) => byId.get(id) ?? panic("Missing accountant import record"),
        ),
      });
      if (file.isErr()) {
        return Result.err(
          new HandlerError({
            status: 409,
            code: "invoice_report_import_unsupported",
            message: file.error.message,
            hint: "Choose another accounting format or export without XML.",
          }),
        );
      }
      if (!add(`${folder}/${format}.xml`, file.value.body)) {
        return tooLarge();
      }
    }
    // Render one at a time so only a single PDF is in flight alongside the ZIP.
    for (const [position, doc] of documents.entries()) {
      const pdf = await renderPdf(doc.id);
      if (pdf.isErr()) {
        return Result.err(pdf.error);
      }
      const filename = fileNameWithExtension({
        name: `${position + 1}-${headOf(doc.number, NAME_PART_MAX_CHARS)}`,
        extension: ".pdf",
      });
      if (!add(`${folder}/${filename}`, pdf.value)) {
        return tooLarge();
      }
      if (doc.currentExcess > 0) {
        excessRows.push([
          filename,
          doc.number,
          currency,
          amount(doc.currentExcess),
        ]);
      }
      documentRows.push([
        filename,
        doc.number,
        doc.documentType,
        doc.issueDate,
        doc.taxableSupplyDate ?? "",
        currency,
        amount(doc.gross),
        amount(doc.vat),
        amount(doc.outstanding),
      ]);
    }
    if (
      excessRows.length > 1 &&
      !add(`${folder}/current-excess.csv`, csv(excessRows))
    ) {
      return tooLarge();
    }
    if (!add(`${folder}/documents.csv`, csv(documentRows))) {
      return tooLarge();
    }
    if (
      legacySettlements.length > 0 &&
      !add(
        `${folder}/legacy-settlements.csv`,
        csv([
          ["settlement_id", "number", "record_date", "currency", "amount"],
          ...legacySettlements.map((entry) => [
            entry.id,
            entry.number,
            entry.recordDate,
            currency,
            amount(entry.amount),
          ]),
        ]),
      )
    ) {
      return tooLarge();
    }
    if (
      !add(
        `${folder}/payments.csv`,
        csv([
          [
            "payment_id",
            "number",
            "paid_on",
            "currency",
            "amount",
            "method",
            "reference",
          ],
          ...payments.map((payment) => [
            payment.id,
            payment.number,
            payment.paidOn,
            currency,
            amount(payment.amount),
            payment.method,
            payment.reference ?? "",
          ]),
        ]),
      )
    ) {
      return tooLarge();
    }
    if (
      !add(
        `${folder}/vat.csv`,
        csv([
          ["rate_bps", "treatment", "currency", "net", "vat"],
          ...vatBreakdown.map((row) => [
            String(row.rateBps),
            row.treatment,
            currency,
            amount(row.net),
            amount(row.vat),
          ]),
        ]),
      )
    ) {
      return tooLarge();
    }
  }
  if (!add("summary.csv", csv(summary))) {
    return tooLarge();
  }
  const body = await zip.generate();
  if (body.byteLength > MAX_ARCHIVE_BYTES) {
    return tooLarge();
  }
  return Result.ok({ body, contentType: "application/zip", extension: "zip" });
};
