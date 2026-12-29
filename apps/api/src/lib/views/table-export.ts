import { panic } from "better-result";

import { isReviewFlag } from "@stll/api-contract";
import type { ReviewFlag } from "@stll/api-contract";
import { ZipArchive } from "@stll/docx-core/zip";
import { toWorksheetName, XLSX_LIMITS } from "@stll/spreadsheet/limits";
import { tableToCsv } from "@stll/spreadsheet/table";
import type {
  SpreadsheetCell,
  SpreadsheetTable,
} from "@stll/spreadsheet/table";
import { tableToXlsx } from "@stll/spreadsheet/xlsx";
import { stripInvalidXmlChars, toXmlText } from "@stll/spreadsheet/xml-text";

import type { JustificationContent } from "@/api/db/schema";
import { formatCourtParagraphMark } from "@/api/lib/case-law/court-paragraph-mark";
import type { QueryEntityResult } from "@/api/lib/entities/query-entities";
import { LIMITS } from "@/api/lib/limits";
import type { ExportColumn } from "@/api/lib/views/export-columns";
import {
  formatExportDate,
  formatFieldContent,
} from "@/api/lib/views/export-format";

// Author shown on every exported cell note. Brand copy keeps "stella"
// lowercase.
const EXPORT_COMMENT_AUTHOR = "stella";

export const SPREADSHEET_EXPORT_LIMITS = {
  /** Longer text is cut to what one Excel cell holds, and says so. */
  cellTextChars: XLSX_LIMITS.cellText,
  /**
   * Column headers come from user-defined property names. 255 keeps
   * headers usable in Excel filters while preventing oversized
   * header XML and pathological column-width calculation.
   */
  headerTextChars: 255,
  /**
   * The endpoint applies this row cap before building CSV/XLSX so a
   * single export cannot produce an unbounded workbook.
   */
  rows: LIMITS.exportRowLimit,
} as const;

const DEFAULT_WORKSHEET_NAME = "Table";
const INTEGER_FORMAT_CODE = "#,##0";
const TRUNCATION_MARKER = "\n[truncated]";

// The one reviewer-flag vocabulary; a flag added there gets a fill and a sort
// rank below, or fails typecheck.
type CellFlagId = ReviewFlag;

export type ExportTable = {
  columns: ExportColumn[];
  rows: ExportRow[];
};

// The writers read nothing but the header off a column, so any tabular
// export (a view, a review's issues table) can share them.
type ExportHeader = Pick<ExportColumn, "header">;
export type ExportTableInput = {
  columns: (ExportColumn | ExportHeader)[];
  rows: ExportRow[];
};

// Absolute-URL context for turning a document cell into a folio deep link.
export type ExportLinkContext = {
  baseUrl: string;
  workspaceId: string;
  viewId: string;
};

type BuildExportTableOptions = {
  link: ExportLinkContext;
  justificationByFieldId: Map<string, JustificationContent>;
};

type ExportCellStyle = "default" | CellFlagId;

type ExportTextCell = {
  type: "text";
  value: string;
  style: ExportCellStyle;
  // Absolute folio URL when the cell is a document file name.
  hyperlink?: string;
  // Rationale/citation note surfaced as an Excel cell comment.
  comment?: string;
};

type ExportNumberCell = {
  type: "number";
  value: number;
  displayValue: string;
  currency: string | null;
  fractionDigits?: number;
  style: ExportCellStyle;
  comment?: string;
};

type ExportCell = ExportTextCell | ExportNumberCell;

type ExportRow = ExportCell[];

/** Cut to `maxChars` UTF-16 code units, the unit Excel's cell limit counts. */
const truncateText = (value: string, maxChars: number): string => {
  if (value.length <= maxChars) {
    return value;
  }

  const kept = value
    .slice(0, Math.max(0, maxChars - TRUNCATION_MARKER.length))
    // The cut may split a surrogate pair; drop its first half.
    .replace(/[\uD800-\uDBFF]$/u, "");
  return `${kept}${TRUNCATION_MARKER}`;
};

export const sanitizeSpreadsheetText = (
  value: string,
  maxChars: number,
): string => truncateText(stripInvalidXmlChars(value), maxChars);

const sanitizeSpreadsheetHeader = (value: string): string =>
  sanitizeSpreadsheetText(value, SPREADSHEET_EXPORT_LIMITS.headerTextChars);

export const sanitizeSpreadsheetCell = (value: string): string =>
  sanitizeSpreadsheetText(value, SPREADSHEET_EXPORT_LIMITS.cellTextChars);

const formatMetadataColumn = (
  column: Extract<ExportColumn, { type: "metadata" }>,
  entity: QueryEntityResult,
  locale: string,
): string => {
  switch (column.id) {
    case "_created-by":
      return entity.createdBy ?? "";
    case "_updated-at":
      return formatExportDate(entity.updatedAt ?? entity.createdAt, locale);
    case "_version":
      return String(entity.version);
    default:
      return "";
  }
};

type ExportTextCellOptions = {
  hyperlink?: string | undefined;
  comment?: string | undefined;
};

const buildTextExportCell = (
  value: string,
  style: ExportCellStyle = "default",
  options: ExportTextCellOptions = {},
): ExportTextCell => {
  const cell: ExportTextCell = {
    type: "text",
    value: sanitizeSpreadsheetCell(value),
    style,
  };
  if (options.hyperlink) {
    cell.hyperlink = options.hyperlink;
  }
  if (options.comment) {
    cell.comment = sanitizeSpreadsheetCell(options.comment);
  }
  return cell;
};

type BuildNumberExportCellOptions = {
  value: number;
  displayValue: string;
  currency: string | null;
  style?: ExportCellStyle | undefined;
  comment?: string | undefined;
};

const buildNumberExportCell = ({
  value,
  displayValue,
  currency,
  style = "default",
  comment,
}: BuildNumberExportCellOptions): ExportNumberCell => {
  const cell: ExportNumberCell = {
    type: "number",
    value,
    displayValue: sanitizeSpreadsheetCell(displayValue),
    currency,
    style,
  };
  if (comment) {
    cell.comment = sanitizeSpreadsheetCell(comment);
  }
  return cell;
};

// Folio deep link to the document behind a file cell. Mirrors the route the
// app itself navigates to when opening a file from a table row
// (`/workspaces/:workspaceId/:viewId/document?entity=&field=`). The target is
// always built from the configured app base URL, never from cell text.
const buildDocumentUrl = ({
  link,
  entityId,
  fieldId,
}: {
  link: ExportLinkContext;
  entityId: string;
  fieldId: string;
}): string =>
  `${link.baseUrl}/workspaces/${link.workspaceId}/${link.viewId}/document` +
  `?entity=${encodeURIComponent(entityId)}&field=${encodeURIComponent(fieldId)}`;

// Folds a graded position's extracted value and its verdict tier into one
// readable cell, e.g. `Net 30 (deviation)`. The tier is the verdict
// single-select value; the export is not label-localized, so that value is the
// stable label.
const mergeVerdictValue = (askValue: string, tier: string): string => {
  if (tier.length === 0) {
    return askValue;
  }
  if (askValue.length === 0) {
    return tier;
  }
  return `${askValue} (${tier})`;
};

const justificationToComment = (
  content: JustificationContent | undefined,
  locale: string,
): string => {
  if (!content) {
    return "";
  }

  const parts: string[] = [];
  for (const block of content.blocks) {
    if (block.kind === "playbook-verdict") {
      if (block.rationale.length > 0) {
        parts.push(block.rationale);
      }
      continue;
    }
    // A cited decision passage exports as the passage itself; it has no
    // statement the model wrote around it. The court's paragraph number
    // follows it, as the chip shows it.
    if (block.kind === "decision-passage") {
      if (block.excerpt.length > 0) {
        parts.push(
          block.courtParagraphNumber === null
            ? block.excerpt
            : `${block.excerpt} (${formatCourtParagraphMark(locale, block.courtParagraphNumber)})`,
        );
      }
      continue;
    }
    for (const statement of block.statements) {
      if (statement.text.length > 0) {
        parts.push(statement.text);
      }
    }
  }

  return parts.join("\n");
};

type BuildPropertyCellParams = {
  column: Extract<ExportColumn, { type: "property" }>;
  fieldByPropertyId: Map<string, QueryEntityResult["fields"][number]>;
  entityId: string;
  locale: string;
  style: ExportCellStyle;
  link: ExportLinkContext;
  justificationByFieldId: Map<string, JustificationContent>;
};

const buildPropertyCell = ({
  column,
  fieldByPropertyId,
  entityId,
  locale,
  style,
  link,
  justificationByFieldId,
}: BuildPropertyCellParams): ExportCell => {
  const field = fieldByPropertyId.get(column.propertyId);
  const content = field?.content;

  const commentField = column.commentPropertyId
    ? fieldByPropertyId.get(column.commentPropertyId)
    : undefined;
  const comment = commentField
    ? justificationToComment(
        justificationByFieldId.get(commentField.id),
        locale,
      )
    : "";
  const commentOption = comment.length > 0 ? comment : undefined;

  if (column.verdictPropertyId) {
    const tier = formatFieldContent(
      fieldByPropertyId.get(column.verdictPropertyId)?.content,
      locale,
    );
    const merged = mergeVerdictValue(formatFieldContent(content, locale), tier);
    return buildTextExportCell(merged, style, { comment: commentOption });
  }

  if (content?.type === "file" && field) {
    return buildTextExportCell(formatFieldContent(content, locale), style, {
      hyperlink: buildDocumentUrl({ link, entityId, fieldId: field.id }),
      comment: commentOption,
    });
  }

  if (content?.type === "int") {
    return buildNumberExportCell({
      value: content.value,
      displayValue: formatFieldContent(content, locale),
      currency: content.currency,
      style,
      comment: commentOption,
    });
  }

  return buildTextExportCell(formatFieldContent(content, locale), style, {
    comment: commentOption,
  });
};

const buildMetadataExportCell = (
  column: Extract<ExportColumn, { type: "metadata" }>,
  entity: QueryEntityResult,
  locale: string,
): ExportCell => {
  if (column.id === "_version") {
    return buildNumberExportCell({
      value: entity.version,
      displayValue: String(entity.version),
      currency: null,
    });
  }

  return buildTextExportCell(formatMetadataColumn(column, entity, locale));
};

const buildListExportCell = (
  column: Extract<ExportColumn, { type: "list" }>,
  entity: QueryEntityResult,
  locale: string,
): ExportCell => {
  switch (column.id) {
    case "_name":
      return buildTextExportCell(entity.name ?? "");
    case "_list-item-type":
      return buildTextExportCell(entity.listItemType ?? "task");
    case "_status":
      return buildTextExportCell(entity.status?.replaceAll("_", " ") ?? "");
    case "_priority":
      return buildTextExportCell(entity.priority ?? "");
    case "_due-date":
      return buildTextExportCell(
        entity.dueDate ? formatExportDate(entity.dueDate, locale) : "",
      );
    default:
      return buildTextExportCell("");
  }
};

const getExportCellStyle = (
  metadata: QueryEntityResult["cellMetadata"][number]["metadata"] | undefined,
): ExportCellStyle => {
  if (!metadata) {
    return "default";
  }

  const firstKnownFlag = metadata.manualFlags.find((flag) =>
    isReviewFlag(flag),
  );
  if (!firstKnownFlag) {
    return "default";
  }

  return firstKnownFlag;
};

export const buildExportTable = (
  columns: ExportColumn[],
  entities: QueryEntityResult[],
  locale: string,
  options: BuildExportTableOptions,
): ExportTable => ({
  columns,
  rows: entities.map((entity) => {
    const fieldByPropertyId = new Map(
      entity.fields.map((field) => [field.propertyId, field]),
    );
    const metadataByPropertyId = new Map(
      entity.cellMetadata.map((entry) => [entry.propertyId, entry.metadata]),
    );

    return columns.map((column) => {
      if (column.type === "property") {
        return buildPropertyCell({
          column,
          fieldByPropertyId,
          entityId: entity.entityId,
          locale,
          style: getExportCellStyle(
            metadataByPropertyId.get(column.propertyId),
          ),
          link: options.link,
          justificationByFieldId: options.justificationByFieldId,
        });
      }

      return column.type === "list"
        ? buildListExportCell(column, entity, locale)
        : buildMetadataExportCell(column, entity, locale);
    });
  }),
});

const CELL_FLAG_FILLS = {
  "needs-review": "FFFEF3E2",
  important: "FFECF3FE",
  "follow-up": "FFF4EEFE",
  contradiction: "FFFDECEC",
  verified: "FFE3F8EF",
} as const satisfies Record<CellFlagId, string>;

const CURRENCY_FORMAT_LABELS = new Map<string, string>(
  Object.entries({
    CHF: "CHF",
    CZK: "K\u010d",
    EUR: "\u20ac",
    GBP: "\u00a3",
    PLN: "z\u0142",
    USD: "$",
  }),
);

const excelNumberFormatLiteral = (value: string): string =>
  value.replaceAll('"', '""');

const numberFormatCode = ({
  currency,
  fractionDigits = 0,
}: ExportNumberCell): string => {
  const decimals =
    fractionDigits === 0
      ? ""
      : `.${(currency ? "0" : "#").repeat(fractionDigits)}`;
  const format = INTEGER_FORMAT_CODE + decimals;
  if (!currency) {
    return format;
  }
  const normalizedCurrency = currency.toUpperCase();
  const label =
    CURRENCY_FORMAT_LABELS.get(normalizedCurrency) ?? normalizedCurrency;

  return `"${excelNumberFormatLiteral(label)}"${format}`;
};

const toSpreadsheetCell = (cell: ExportCell): SpreadsheetCell => {
  const presentation = {
    ...(cell.style === "default" ? {} : { fill: CELL_FLAG_FILLS[cell.style] }),
    ...(cell.comment
      ? {
          note: {
            author: EXPORT_COMMENT_AUTHOR,
            text: sanitizeSpreadsheetCell(cell.comment),
          },
        }
      : {}),
  };
  if (cell.type === "number") {
    return {
      type: "number",
      value: cell.value,
      text: cell.displayValue,
      numberFormat: numberFormatCode(cell),
      ...presentation,
    };
  }
  return {
    type: "text",
    text: sanitizeSpreadsheetCell(cell.value),
    ...(cell.hyperlink ? { hyperlink: cell.hyperlink } : {}),
    ...presentation,
  };
};

const toSpreadsheetTable = ({
  columns,
  rows,
}: ExportTableInput): SpreadsheetTable => ({
  columns: columns.map(({ header }) => ({
    header: sanitizeSpreadsheetHeader(header),
  })),
  rows: rows.map((row) => row.map(toSpreadsheetCell)),
});

export const buildCsvExport = (table: ExportTableInput): string =>
  tableToCsv(toSpreadsheetTable(table));

export const buildXlsxExport = async ({
  worksheetName = DEFAULT_WORKSHEET_NAME,
  ...table
}: ExportTableInput & { worksheetName?: string }): Promise<ArrayBuffer> => {
  const workbook = await tableToXlsx(toSpreadsheetTable(table), {
    worksheetName: toWorksheetName(worksheetName, DEFAULT_WORKSHEET_NAME),
    // Only file cells carry folio links. Keep their names in view when
    // scrolling across a review, without pinning unrelated columns in other
    // exports.
    freezeFirstColumn: table.rows.some((row) => {
      const first = row.at(0);
      return first?.type === "text" && Boolean(first.hyperlink);
    }),
  });
  if (workbook.isErr()) {
    // The text is cut to a cell above, and every export caps its rows and
    // columns far below a worksheet's.
    return panic("An export exceeded one worksheet", workbook.error);
  }
  return workbook.value.buffer;
};

/** Builds a deliberately plain Word document whose only content is the visible
 * table. Unlike report exports, this has no template or generated narrative. */
export const buildDocxExport = async ({
  columns,
  rows,
}: ExportTableInput): Promise<ArrayBuffer> => {
  const zip = new ZipArchive();
  zip.set("[Content_Types].xml", docxContentTypesXml);
  zip.set("_rels/.rels", docxRootRelationshipsXml);
  zip.set("word/document.xml", buildDocxDocumentXml(columns, rows));

  return (await zip.generate()).buffer;
};

const cellDisplayValue = (cell: ExportCell): string => {
  if (cell.type === "text") {
    return cell.value;
  }

  return cell.displayValue;
};

const docxContentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;

const docxRootRelationshipsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

const sanitizeDocxText = (value: string): string =>
  sanitizeSpreadsheetCell(value).replace(/\r\n?/gu, "\n");

const buildDocxTextRuns = (value: string): string =>
  sanitizeDocxText(value)
    .split("\n")
    .map(
      (line, index) =>
        `${index > 0 ? "<w:br/>" : ""}<w:t xml:space="preserve">${toXmlText(line)}</w:t>`,
    )
    .join("");

const buildDocxCellXml = (value: string, header: boolean): string => {
  const runProperties = header ? "<w:rPr><w:b/></w:rPr>" : "";
  const cellProperties = header
    ? '<w:tcPr><w:shd w:fill="E7E5E4"/></w:tcPr>'
    : "<w:tcPr/>";
  return `<w:tc>${cellProperties}<w:p><w:r>${runProperties}${buildDocxTextRuns(value)}</w:r></w:p></w:tc>`;
};

const buildDocxDocumentXml = (
  columns: ExportHeader[],
  rows: ExportRow[],
): string => {
  const headerRow = `<w:tr><w:trPr><w:tblHeader/></w:trPr>${columns
    .map((column) =>
      buildDocxCellXml(sanitizeSpreadsheetHeader(column.header), true),
    )
    .join("")}</w:tr>`;
  const bodyRows = rows
    .map(
      (row) =>
        `<w:tr>${row
          .map((cell) => buildDocxCellXml(cellDisplayValue(cell), false))
          .join("")}</w:tr>`,
    )
    .join("");

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:tbl>
      <w:tblPr>
        <w:tblW w:w="0" w:type="auto"/>
        <w:tblLayout w:type="autofit"/>
        <w:tblBorders>
          <w:top w:val="single" w:sz="4" w:color="B8B8B8"/>
          <w:left w:val="single" w:sz="4" w:color="B8B8B8"/>
          <w:bottom w:val="single" w:sz="4" w:color="B8B8B8"/>
          <w:right w:val="single" w:sz="4" w:color="B8B8B8"/>
          <w:insideH w:val="single" w:sz="4" w:color="D6D3D1"/>
          <w:insideV w:val="single" w:sz="4" w:color="D6D3D1"/>
        </w:tblBorders>
        <w:tblCellMar>
          <w:top w:w="80" w:type="dxa"/>
          <w:left w:w="100" w:type="dxa"/>
          <w:bottom w:w="80" w:type="dxa"/>
          <w:right w:w="100" w:type="dxa"/>
        </w:tblCellMar>
      </w:tblPr>
      ${headerRow}${bodyRows}
    </w:tbl>
    <w:sectPr>
      <w:pgSz w:w="15840" w:h="12240" w:orient="landscape"/>
      <w:pgMar w:top="720" w:right="720" w:bottom="720" w:left="720" w:header="360" w:footer="360" w:gutter="0"/>
    </w:sectPr>
  </w:body>
</w:document>`;
};
