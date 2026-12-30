import { panic, Result } from "better-result";

import { ZipArchive } from "@stll/docx-core/zip";

import { checkXlsxLimits, dateSerial } from "./limits.ts";
import type { XlsxRefusedError } from "./limits.ts";
import {
  createStyles,
  GENERAL_FORMAT_ID,
  SHORT_DATE_FORMAT_ID,
} from "./styles.ts";
import type { Styles } from "./styles.ts";
import { bodyRows } from "./table.ts";
import type { SpreadsheetCell, SpreadsheetTable } from "./table.ts";
import { stripInvalidXmlChars, toXmlText } from "./xml-text.ts";

const MIN_COLUMN_WIDTH = 12;
const MAX_COLUMN_WIDTH = 42;

const columnName = (index: number): string => {
  let n = index + 1;
  let name = "";
  while (n > 0) {
    const remainder = (n - 1) % 26;
    name = String.fromCodePoint(65 + remainder) + name;
    n = Math.floor((n - 1) / 26);
  }
  return name;
};

type CellHyperlink = { ref: string; url: string; relId: string };
type CellNote = {
  ref: string;
  author: string;
  text: string;
  row: number;
  column: number;
};

const collectAnnotations = (rows: readonly (readonly SpreadsheetCell[])[]) => {
  const hyperlinks: CellHyperlink[] = [];
  const notes: CellNote[] = [];
  for (const [rowIndex, row] of rows.entries()) {
    for (const [column, cell] of row.entries()) {
      const ref = `${columnName(column)}${rowIndex + 2}`;
      if (cell.type === "text" && cell.hyperlink !== undefined) {
        hyperlinks.push({
          ref,
          url: cell.hyperlink,
          relId: `rId${hyperlinks.length + 1}`,
        });
      }
      if (cell.note !== undefined) {
        notes.push({ ref, ...cell.note, row: rowIndex + 1, column });
      }
    }
  }
  return { hyperlinks, notes };
};

/** Each column fits its longest text, within readable bounds. */
const buildColumnsXml = (
  { columns }: SpreadsheetTable,
  rows: readonly (readonly SpreadsheetCell[])[],
): string => {
  if (columns.length === 0) {
    return "";
  }
  const longest = columns.map(({ header }) => header.length);
  for (const row of rows) {
    for (const [index, { text }] of row.entries()) {
      longest[index] = Math.max(longest[index] ?? 0, text.length);
    }
  }
  const columnsXml = columns
    .map((_, index) => {
      const padded = Math.ceil((longest[index] ?? 0) * 1.1) + 2;
      const width = Math.min(
        MAX_COLUMN_WIDTH,
        Math.max(MIN_COLUMN_WIDTH, padded),
      );
      return `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`;
    })
    .join("");
  return `<cols>${columnsXml}</cols>`;
};

type CellPosition = { ref: string; styleId: number };

// An inline string is data: Excel never evaluates it, so text that starts with
// `=`, `+`, `-` or `@` cannot become a formula.
const inlineStringXml = (
  value: string,
  { ref, styleId }: CellPosition,
): string => {
  const text = stripInvalidXmlChars(value);
  const preserve = /^\s|\s$/u.test(text) ? ' xml:space="preserve"' : "";
  return `<c r="${ref}" s="${styleId}" t="inlineStr"><is><t${preserve}>${toXmlText(text)}</t></is></c>`;
};

const buildHeaderRowXml = (
  columns: SpreadsheetTable["columns"],
  styleId: number,
): string => {
  const cells = columns
    .map(({ header }, column) =>
      inlineStringXml(header, { ref: `${columnName(column)}1`, styleId }),
    )
    .join("");
  return `<row r="1" ht="22" customHeight="1">${cells}</row>`;
};

const cellFormat = (cell: SpreadsheetCell) => {
  if (cell.type === "text") {
    return null;
  }
  if (cell.numberFormat !== undefined) {
    return { code: cell.numberFormat };
  }
  return {
    id: cell.type === "date" ? SHORT_DATE_FORMAT_ID : GENERAL_FORMAT_ID,
  };
};

// A cell has exactly one font, so the totals row's bold wins over a link.
const cellFont = (cell: SpreadsheetCell, isTotals: boolean) => {
  if (isTotals) {
    return "bold";
  }
  return cell.type === "text" && cell.hyperlink !== undefined
    ? "link"
    : "plain";
};

type BuildRowsXmlOptions = {
  rows: readonly (readonly SpreadsheetCell[])[];
  totalsIndex: number | null;
  styles: Styles;
};

const buildRowsXml = ({
  rows,
  totalsIndex,
  styles,
}: BuildRowsXmlOptions): string =>
  rows
    .map((row, rowIndex) => {
      const cells = row.map((cell, column) => {
        const position = {
          ref: `${columnName(column)}${rowIndex + 2}`,
          styleId: styles.bodyStyleId({
            font: cellFont(cell, rowIndex === totalsIndex),
            fill: cell.fill,
            format: cellFormat(cell),
          }),
        };
        if (cell.type === "text") {
          return inlineStringXml(cell.text, position);
        }
        const value =
          cell.type === "date"
            ? (dateSerial(cell.value) ?? panic("An unchecked date was written"))
            : cell.value;
        return `<c r="${position.ref}" s="${position.styleId}"><v>${String(value)}</v></c>`;
      });
      return `<row r="${rowIndex + 2}">${cells.join("")}</row>`;
    })
    .join("");

type FilterBounds = { lastColumn: string; lastRow: number } | null;

type BuildSheetXmlParams = {
  filter: FilterBounds;
  freezeFirstColumn: boolean;
  columnsXml: string;
  rowsXml: string;
  hyperlinks: readonly CellHyperlink[];
  vmlRelId: string | null;
};

const buildSheetXml = ({
  filter,
  freezeFirstColumn,
  columnsXml,
  rowsXml,
  hyperlinks,
  vmlRelId,
}: BuildSheetXmlParams): string => {
  const panes = freezeFirstColumn
    ? `<pane xSplit="1" ySplit="1" topLeftCell="B2" activePane="bottomRight" state="frozen"/>
      <selection pane="topRight" activeCell="B1" sqref="B1"/>
      <selection pane="bottomLeft" activeCell="A2" sqref="A2"/>
      <selection pane="bottomRight" activeCell="B2" sqref="B2"/>`
    : `<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>
      <selection pane="bottomLeft" activeCell="A2" sqref="A2"/>`;
  const autoFilterXml = filter
    ? `<autoFilter ref="A1:${filter.lastColumn}${filter.lastRow}"/>`
    : "";
  const hyperlinksXml =
    hyperlinks.length > 0
      ? `<hyperlinks>${hyperlinks
          .map(
            (hyperlink) =>
              `<hyperlink ref="${hyperlink.ref}" r:id="${hyperlink.relId}"/>`,
          )
          .join("")}</hyperlinks>`
      : "";
  const legacyDrawingXml = vmlRelId
    ? `<legacyDrawing r:id="${vmlRelId}"/>`
    : "";

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheetViews>
    <sheetView workbookViewId="0">
      ${panes}
    </sheetView>
  </sheetViews>
  <sheetFormatPr defaultRowHeight="18"/>
  ${columnsXml}
  <sheetData>${rowsXml}</sheetData>
  ${autoFilterXml}
  ${hyperlinksXml}
  ${legacyDrawingXml}
</worksheet>`;
};

const RELATIONSHIP_TYPE_BASE =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

const buildContentTypesXml = (hasNotes: boolean): string => {
  const commentDefaults = hasNotes
    ? '\n  <Default Extension="vml" ContentType="application/vnd.openxmlformats-officedocument.vmlDrawing"/>'
    : "";
  const commentOverride = hasNotes
    ? '\n  <Override PartName="/xl/comments1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.comments+xml"/>'
    : "";

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>${commentDefaults}
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${commentOverride}
</Types>`;
};

type BuildWorksheetRelsParams = {
  hyperlinks: readonly CellHyperlink[];
  hasNotes: boolean;
  commentsRelId: string;
  vmlRelId: string;
};

// Cell hyperlinks are the only `TargetMode="External"` parts the writer emits,
// and only from a cell's `hyperlink`, never from its text.
const buildWorksheetRelsXml = ({
  hyperlinks,
  hasNotes,
  commentsRelId,
  vmlRelId,
}: BuildWorksheetRelsParams): string => {
  const hyperlinkRels = hyperlinks
    .map(
      (hyperlink) =>
        `<Relationship Id="${hyperlink.relId}" Type="${RELATIONSHIP_TYPE_BASE}/hyperlink" Target="${toXmlText(hyperlink.url)}" TargetMode="External"/>`,
    )
    .join("");
  const commentRels = hasNotes
    ? `<Relationship Id="${commentsRelId}" Type="${RELATIONSHIP_TYPE_BASE}/comments" Target="../comments1.xml"/><Relationship Id="${vmlRelId}" Type="${RELATIONSHIP_TYPE_BASE}/vmlDrawing" Target="../drawings/vmlDrawing1.vml"/>`
    : "";

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${hyperlinkRels}${commentRels}</Relationships>`;
};

const buildCommentsXml = (notes: readonly CellNote[]): string => {
  const authors = [...new Set(notes.map(({ author }) => author))];
  const authorsXml = authors
    .map((author) => `<author>${toXmlText(author)}</author>`)
    .join("");
  const commentsXml = notes
    .map(
      ({ author, ref, text }) =>
        `<comment ref="${ref}" authorId="${authors.indexOf(author)}"><text><r><t xml:space="preserve">${toXmlText(text)}</t></r></text></comment>`,
    )
    .join("");

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><authors>${authorsXml}</authors><commentList>${commentsXml}</commentList></comments>`;
};

// Excel renders cell notes from a legacy VML drawing: one hidden text box per
// note, anchored to its cell.
const buildVmlDrawingXml = (notes: readonly CellNote[]): string => {
  const shapes = notes
    .map((note, index) => {
      const shapeId = `_x0000_s${1025 + index}`;
      const anchor = `${note.column + 1}, 15, ${note.row}, 2, ${
        note.column + 3
      }, 15, ${note.row + 4}, 4`;
      return `<v:shape id="${shapeId}" type="#_x0000_t202" style="position:absolute;margin-left:60pt;margin-top:1.5pt;width:144pt;height:75.75pt;z-index:${
        index + 1
      };visibility:hidden" fillcolor="#ffffe1" o:insetmode="auto"><v:fill color2="#ffffe1"/><v:shadow on="t" color="black" obscured="t"/><v:path o:connecttype="none"/><v:textbox style="mso-direction-alt:auto"><div style="text-align:left"></div></v:textbox><x:ClientData ObjectType="Note"><x:MoveWithCells/><x:SizeWithCells/><x:Anchor>${anchor}</x:Anchor><x:AutoFill>False</x:AutoFill><x:Row>${note.row}</x:Row><x:Column>${note.column}</x:Column></x:ClientData></v:shape>`;
    })
    .join("");

  return `<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel"><o:shapelayout v:ext="edit"><o:idmap v:ext="edit" data="1"/></o:shapelayout><v:shapetype id="_x0000_t202" coordsize="21600,21600" o:spt="202" path="m,l,21600r21600,l21600,xe"><v:stroke joinstyle="miter"/><v:path gradientshapeok="t" o:connecttype="rect"/></v:shapetype>${shapes}</xml>`;
};

const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

const buildWorkbookXml = (
  worksheetName: string,
  filter: FilterBounds,
): string => {
  // Calc imports the filter through this sheet-local name. Quote the sheet
  // as a spreadsheet reference before escaping the surrounding XML.
  const sheet = toXmlText(worksheetName.replaceAll("'", "''"));
  const definedNames = filter
    ? `<definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">'${sheet}'!$A$1:$${filter.lastColumn}$${filter.lastRow}</definedName></definedNames>`
    : "";
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="${toXmlText(worksheetName)}" sheetId="1" r:id="rId1"/>
  </sheets>
  ${definedNames}
</workbook>`;
};

const workbookRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

type XlsxOptions = {
  /** See `toWorksheetName` for a name that comes from a person. */
  worksheetName: string;
  /** Keep the first column in view while scrolling, as the header row is. */
  freezeFirstColumn?: boolean;
};

/**
 * The table as an XLSX workbook with one worksheet: a frozen, filterable
 * header row, columns sized to their text, and typed cells. A table Excel
 * cannot hold in full is refused, never cut.
 */
export const tableToXlsx = async (
  table: SpreadsheetTable,
  { worksheetName, freezeFirstColumn = false }: XlsxOptions,
): Promise<Result<Uint8Array<ArrayBuffer>, XlsxRefusedError>> => {
  const checked = checkXlsxLimits(table, worksheetName);
  if (checked.isErr()) {
    return Result.err(checked.error);
  }
  const { columns, totals } = table;
  const rows = bodyRows(table);
  const styles = createStyles();
  const { hyperlinks, notes } = collectAnnotations(rows);
  const hasNotes = notes.length > 0;
  const commentsRelId = `rId${hyperlinks.length + 1}`;
  const vmlRelId = `rId${hyperlinks.length + 2}`;
  const filter =
    columns.length === 0
      ? null
      : {
          lastColumn: columnName(columns.length - 1),
          lastRow: table.rows.length + 1,
        };
  // Writing the rows registers the styles they use, so it precedes styles.xml.
  const rowsXml = `${buildHeaderRowXml(columns, styles.headerStyleId)}${buildRowsXml(
    {
      rows,
      totalsIndex: totals === undefined ? null : rows.length - 1,
      styles,
    },
  )}`;

  const zip = new ZipArchive();
  zip.set("[Content_Types].xml", buildContentTypesXml(hasNotes));
  zip.set("_rels/.rels", rootRelsXml);
  zip.set("xl/workbook.xml", buildWorkbookXml(worksheetName, filter));
  zip.set("xl/_rels/workbook.xml.rels", workbookRelsXml);
  zip.set("xl/styles.xml", styles.toXml());
  zip.set(
    "xl/worksheets/sheet1.xml",
    buildSheetXml({
      filter,
      freezeFirstColumn: freezeFirstColumn && columns.length > 1,
      columnsXml: buildColumnsXml(table, rows),
      rowsXml,
      hyperlinks,
      vmlRelId: hasNotes ? vmlRelId : null,
    }),
  );
  if (hyperlinks.length > 0 || hasNotes) {
    zip.set(
      "xl/worksheets/_rels/sheet1.xml.rels",
      buildWorksheetRelsXml({ hyperlinks, hasNotes, commentsRelId, vmlRelId }),
    );
  }
  if (hasNotes) {
    zip.set("xl/comments1.xml", buildCommentsXml(notes));
    zip.set("xl/drawings/vmlDrawing1.vml", buildVmlDrawingXml(notes));
  }
  return Result.ok(await zip.generate());
};
