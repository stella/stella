import { toXmlText } from "./xml-text.ts";

/** Format codes Excel ships under a fixed id; any other is declared. */
const BUILT_IN_FORMAT_IDS: ReadonlyMap<string, number> = new Map([
  ["#,##0", 3],
  ["#,##0.00", 4],
]);
/** The reader's own rendering: General for numbers, its short date for dates. */
export const GENERAL_FORMAT_ID = 0;
export const SHORT_DATE_FORMAT_ID = 14;
const FIRST_CUSTOM_FORMAT_ID = 164;

/** Fills every workbook declares: the two Excel reserves, then the header's. */
const BASE_FILLS = [
  '<fill><patternFill patternType="none"/></fill>',
  '<fill><patternFill patternType="gray125"/></fill>',
  '<fill><patternFill patternType="solid"><fgColor rgb="FFE5E7EB"/><bgColor indexed="64"/></patternFill></fill>',
] as const;
const NO_FILL_ID = 0;

const PLAIN_XF =
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>';
const HEADER_XF =
  '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>';

/** Positions in the `<fonts>` list `styles.xml` writes. */
const FONT_IDS = { plain: 0, bold: 1, link: 2 } as const;

type BodyStyle = {
  font: keyof typeof FONT_IDS;
  fill: string | undefined;
  /** `null` for text, which has no number format. */
  format: { id: number } | { code: string } | null;
};

/** Distinct entries in first-use order; an entry's id is its position. */
const createIdList = (initial: readonly string[]) => {
  const ids = new Map(initial.map((entry, index) => [entry, index]));
  return {
    entries: () => [...ids.keys()],
    idOf: (entry: string): number => {
      const id = ids.get(entry) ?? ids.size;
      ids.set(entry, id);
      return id;
    },
  };
};

/**
 * The workbook's styles, each declared once and only if a cell uses it. Ids
 * are positions in the lists `styles.xml` writes.
 */
export const createStyles = () => {
  const customFormats = createIdList([]);
  const fills = createIdList(BASE_FILLS);
  const cellXfs = createIdList([PLAIN_XF]);

  const formatId = (format: BodyStyle["format"]): number => {
    if (format === null) {
      return GENERAL_FORMAT_ID;
    }
    if ("id" in format) {
      return format.id;
    }
    return (
      BUILT_IN_FORMAT_IDS.get(format.code) ??
      FIRST_CUSTOM_FORMAT_ID + customFormats.idOf(format.code)
    );
  };

  const bodyStyleId = ({ font, fill, format }: BodyStyle): number => {
    const fillId =
      fill === undefined
        ? NO_FILL_ID
        : fills.idOf(
            `<fill><patternFill patternType="solid"><fgColor rgb="${toXmlText(fill)}"/><bgColor indexed="64"/></patternFill></fill>`,
          );
    const applied = [
      format === null ? "" : ' applyNumberFormat="1"',
      font === "plain" ? "" : ' applyFont="1"',
      fill === undefined ? "" : ' applyFill="1"',
    ].join("");
    return cellXfs.idOf(
      `<xf numFmtId="${formatId(format)}" fontId="${FONT_IDS[font]}" fillId="${fillId}" borderId="1" xfId="0"${applied} applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>`,
    );
  };

  // Every workbook has a body and a header style, whatever its cells use.
  bodyStyleId({ font: "plain", fill: undefined, format: null });
  const headerStyleId = cellXfs.idOf(HEADER_XF);

  const toXml = (): string => {
    const formatCodes = customFormats.entries();
    const fillsXml = fills.entries();
    const cellXfsXml = cellXfs.entries();
    const formatsXml =
      formatCodes.length > 0
        ? `  <numFmts count="${formatCodes.length}">
    ${formatCodes
      .map(
        (code, index) =>
          `<numFmt numFmtId="${FIRST_CUSTOM_FORMAT_ID + index}" formatCode="${toXmlText(code)}"/>`,
      )
      .join("\n    ")}
  </numFmts>
`
        : "";
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
${formatsXml}  <fonts count="3">
    <font><sz val="11"/><color theme="1"/><name val="Aptos"/></font>
    <font><b/><sz val="11"/><color rgb="FF111827"/><name val="Aptos"/></font>
    <font><u/><sz val="11"/><color rgb="FF1D4ED8"/><name val="Aptos"/></font>
  </fonts>
  <fills count="${fillsXml.length}">
    ${fillsXml.join("\n    ")}
  </fills>
  <borders count="2">
    <border/>
    <border>
      <left style="thin"><color rgb="FFD1D5DB"/></left>
      <right style="thin"><color rgb="FFD1D5DB"/></right>
      <top style="thin"><color rgb="FFD1D5DB"/></top>
      <bottom style="thin"><color rgb="FFD1D5DB"/></bottom>
    </border>
  </borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="${cellXfsXml.length}">
    ${cellXfsXml.join("\n    ")}
  </cellXfs>
</styleSheet>`;
  };

  return { bodyStyleId, headerStyleId, toXml };
};

export type Styles = ReturnType<typeof createStyles>;
