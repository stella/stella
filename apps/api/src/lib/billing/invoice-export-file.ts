import { panic, Result } from "better-result";

import { XLSX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";
import {
  buildEso9Table,
  buildFlexibeeXml,
  buildInvoiceLinesTable,
  buildInvoicePaymentsTable,
  buildInvoiceSummaryTable,
  buildIsdocFiles,
  buildKsefFa3Files,
  buildLedes1998b,
  buildMoneyS3Xml,
  buildPeppolSkFiles,
  buildPohodaXml,
  buildUblFiles,
  invoiceWorkbookAmount,
  invoiceWorkbookQuantity,
  InvoicingInputError,
} from "@stll/invoicing";
import type {
  InvoiceExportError,
  InvoiceExportRecord,
  InvoiceTable,
  InvoiceTableCell,
  InvoiceTableLanguage,
} from "@stll/invoicing";

import { buildXlsxExport } from "@/api/lib/views/table-export";
import type { ExportTableInput } from "@/api/lib/views/table-export";

export const INVOICE_EXPORT_FORMATS = [
  "xlsx",
  "xlsx_lines",
  "xlsx_payments",
  "pohoda",
  "money_s3",
  "flexibee",
  "isdoc",
  "ubl",
  "peppol_sk",
  "ksef_fa3",
  "eso9",
  "ledes_1998b",
] as const;

type InvoiceExportFormat = (typeof INVOICE_EXPORT_FORMATS)[number];

export type InvoiceExportFile = {
  body: Uint8Array;
  contentType: string;
  extension: string;
};

const XML_MIME_TYPE = "application/xml";
const ZIP_MIME_TYPE = "application/zip";

type ExportCell = ExportTableInput["rows"][number][number];

const exportCell = (cell: InvoiceTableCell): ExportCell | null => {
  if (cell.type === "text") {
    return { type: "text", value: cell.value, style: "default" };
  }
  if (cell.type === "number") {
    return {
      type: "number",
      value: cell.value,
      displayValue: String(cell.value),
      currency: null,
      fractionDigits: Number.isInteger(cell.value) ? 0 : 4,
      style: "default",
    };
  }
  const amount =
    cell.type === "quantity"
      ? invoiceWorkbookQuantity(cell)
      : invoiceWorkbookAmount(cell);
  return amount === null
    ? null
    : { type: "number", ...amount, style: "default" };
};

const xlsx = async (
  table: InvoiceTable,
  worksheetName: string,
): Promise<Result<InvoiceExportFile, InvoicingInputError>> => {
  const rows: ExportTableInput["rows"] = [];
  for (const row of table.rows) {
    const cells: ExportCell[] = [];
    for (const cell of row) {
      const converted = exportCell(cell);
      if (converted === null) {
        // Substituting text would silently omit the value from spreadsheet sums.
        return Result.err(
          new InvoicingInputError({
            message:
              cell.type === "quantity"
                ? "An invoice line quantity exceeds Excel's numeric precision. Choose another export format."
                : "An invoice amount exceeds Excel's numeric precision. Choose another export format.",
          }),
        );
      }
      cells.push(converted);
    }
    rows.push(cells);
  }
  const columns = table.headers.map((header) => ({ header }));
  return Result.ok({
    body: new Uint8Array(
      await buildXlsxExport({ columns, rows, worksheetName }),
    ),
    contentType: XLSX_MIME_TYPE,
    extension: "xlsx",
  });
};

const textFile = (
  content: string,
  contentType: string,
  extension: string,
): InvoiceExportFile => ({
  body: new TextEncoder().encode(content),
  contentType,
  extension,
});

type PaymentTableInput = Parameters<typeof buildInvoicePaymentsTable>[0];
type DocumentFormat = Exclude<InvoiceExportFormat, "xlsx_payments">;

type BuildInvoiceExportOptions = {
  lang: InvoiceTableLanguage;
  packageId: string;
} & (
  | ({ format: "xlsx_payments" } & PaymentTableInput)
  | {
      records: readonly InvoiceExportRecord[];
      format: DocumentFormat;
      ledger: PaymentTableInput["ledger"];
    }
  | {
      records: readonly InvoiceExportRecord[];
      format: Exclude<DocumentFormat, "xlsx">;
      ledger?: never;
    }
);

/** The export file for issued invoices in one of the supported formats. */
export const buildInvoiceExportFile = async (
  options: BuildInvoiceExportOptions,
): Promise<Result<InvoiceExportFile, InvoiceExportError>> => {
  const { format, records, lang, packageId } = options;
  switch (format) {
    case "xlsx":
      return await xlsx(
        buildInvoiceSummaryTable({ records, ledger: options.ledger }, lang),
        "Invoices",
      );
    case "xlsx_payments":
      return await xlsx(
        buildInvoicePaymentsTable({ records, ledger: options.ledger }, lang),
        lang === "cs" ? "Úhrady a vratky" : "Payments and refunds",
      );
    case "xlsx_lines":
      return await xlsx(buildInvoiceLinesTable(records, lang), "Invoice lines");
    case "eso9":
      return await xlsx(buildEso9Table(records), "Worksheet");
    case "pohoda":
      return buildPohodaXml(records, packageId).map((xml) =>
        textFile(xml, XML_MIME_TYPE, "xml"),
      );
    case "money_s3":
      return buildMoneyS3Xml(records).map((xml) =>
        textFile(xml, XML_MIME_TYPE, "xml"),
      );
    case "flexibee":
      return buildFlexibeeXml(records).map((xml) =>
        textFile(xml, XML_MIME_TYPE, "xml"),
      );
    case "ledes_1998b":
      return buildLedes1998b(records).map((ledes) =>
        textFile(ledes, "text/plain; charset=utf-8", "txt"),
      );
    case "isdoc": {
      const files = buildIsdocFiles(records);
      return files.isErr()
        ? Result.err(files.error)
        : Result.ok(await documentsFile(files.value, "isdoc"));
    }
    case "ubl": {
      const files = buildUblFiles(records);
      return files.isErr()
        ? Result.err(files.error)
        : Result.ok(await documentsFile(files.value, "xml"));
    }
    case "peppol_sk": {
      const files = buildPeppolSkFiles(records);
      return files.isErr()
        ? Result.err(files.error)
        : Result.ok(await documentsFile(files.value, "xml"));
    }
    case "ksef_fa3": {
      const files = buildKsefFa3Files(records, new Date());
      return files.isErr()
        ? Result.err(files.error)
        : Result.ok(await documentsFile(files.value, "xml"));
    }
    default: {
      format satisfies never;
      return panic("Unknown invoice export format");
    }
  }
};

/**
 * The entry name for a file, numbered when an earlier entry took it: two
 * invoice numbers can sanitize to the same name, and a zip keeps only the
 * last file under one name.
 */
const uniqueEntryName = (
  fileName: string,
  taken: Set<string>,
  nextSuffixByKey: Map<string, number>,
): string => {
  const lowerOriginal = fileName.toLowerCase();
  if (!taken.has(lowerOriginal)) {
    taken.add(lowerOriginal);
    return fileName;
  }
  const dot = fileName.lastIndexOf(".");
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  const extension = dot > 0 ? fileName.slice(dot) : "";
  // Case-insensitive file systems would still merge FV_1.xml and fv_1.xml.
  let copy = nextSuffixByKey.get(lowerOriginal) ?? 2;
  let name = `${stem}-${copy}${extension}`;
  let lowerName = name.toLowerCase();
  while (taken.has(lowerName)) {
    copy += 1;
    name = `${stem}-${copy}${extension}`;
    lowerName = name.toLowerCase();
  }
  nextSuffixByKey.set(lowerOriginal, copy + 1);
  taken.add(lowerName);
  return name;
};

/** One e-invoice as itself; several as a zip of one file each. */
const documentsFile = async (
  files: readonly { fileName: string; content: string }[],
  extension: string,
): Promise<InvoiceExportFile> => {
  const [only, ...rest] = files;
  if (only && rest.length === 0) {
    return textFile(only.content, XML_MIME_TYPE, extension);
  }
  const zip = new ZipArchive();
  const taken = new Set<string>();
  const nextSuffixByKey = new Map<string, number>();
  for (const file of files) {
    zip.set(
      uniqueEntryName(file.fileName, taken, nextSuffixByKey),
      file.content,
    );
  }
  return {
    body: await zip.generate(),
    contentType: ZIP_MIME_TYPE,
    extension: "zip",
  };
};
