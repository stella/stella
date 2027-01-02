import type { Block, TableCell } from "@stll/legal-ast/document-ast";

type CellSource = string | (Omit<TableCell, "inlines"> & { plainText: string });

const tableBlock = (
  id: string,
  rows: readonly (readonly CellSource[])[],
): Block => ({
  anchorId: id,
  id,
  plainText: "",
  rows: rows.map((row) =>
    row.map((source) => {
      const cell = typeof source === "string" ? { plainText: source } : source;
      return { ...cell, inlines: [{ text: cell.plainText, type: "text" }] };
    }),
  ),
  type: "table",
});

const GRADES = Array.from({ length: 12 }, (_, index) => index + 1);
const WIDE_COLUMNS = Array.from({ length: 16 }, (_, index) => index + 1);

/** A table of a right-to-left text, which starts at the right edge. */
export const READER_TABLE_RTL_BLOCKS: readonly Block[] = [
  tableBlock("wide-rtl", [
    WIDE_COLUMNS.map((column) => `وعاء التقدير ${String(column)}`),
    WIDE_COLUMNS.map((column) => String(column * 1250)),
  ]),
];

/**
 * Tables as publishers print them: one whose rows end early and close with a
 * note, one with stated spans, one wider than any reading column, one of
 * amounts with a short row, and one whose first column only counts the rows.
 */
export const READER_TABLE_BLOCKS: readonly Block[] = [
  tableBlock("units", [
    ["Veličina", "Jednotka", "Vyjádření"],
    ["", "Název", "Značka", "V jednotkách SI", "V základních jednotkách SI"],
    ["Rovinný úhel", "radián", "rad", "", "m • m-1"],
    ["Prostorový úhel", "steradián", "sr", "", "m2 • m-2"],
    ["Tlak, napětí", "pascal", "Pa", "N • m-2", "m-1 • kg • s-2"],
    [
      "Elektrický potenciál, rozdíl elektrických potenciálů, elektrické napětí",
      "volt",
      "V",
      "W • A-1",
      "m2 • kg • s-3 • A-1",
    ],
    ["Aktivita (radionuklidu)", "becquerel", "Bq", "", "s-1"],
    [
      "1) Zvláštní názvy pro jednotku výkonu: název volt-ampér (značka „VA“), je-li použit, vyjadřuje zdánlivý výkon střídavého elektrického proudu, a var (značka „var“), je-li použit, vyjadřuje jalový elektrický výkon. Jednotka var není zahrnuta v usneseních CGPM.",
    ],
  ]),
  tableBlock("spans", [
    [
      { header: true, plainText: "Veličina", rowSpan: 2 },
      { colSpan: 2, header: true, plainText: "Jednotka" },
    ],
    [
      { header: true, plainText: "Název" },
      { header: true, plainText: "Značka" },
    ],
    ["Délka", "metr", "m"],
    ["Hmotnost", "kilogram", "kg"],
  ]),
  tableBlock("wide", [
    WIDE_COLUMNS.map((column) => `Vyměřovací základ ${String(column)}`),
    WIDE_COLUMNS.map((column) => `${String(column * 1250)} Kč`),
  ]),
  tableBlock("amounts", [
    ["Položka", "Základ", "Sazba", "Částka v Kč"].map((plainText) => ({
      header: true,
      plainText,
    })),
    ["Náhrada škody", "120 000", "14,25 %", "17 100"],
    ["Náklady řízení", "3 000", "30 %", "900"],
    ["Soudní poplatek", "1 000"],
    [{ colSpan: 3, plainText: "Celkem" }, "19 000"],
  ]),
  tableBlock("grades", [
    ["Třída", "Praxe", ...GRADES.map((grade) => `Stupeň ${String(grade)}`)],
    ...["do 2 let", "do 4 let", "do 6 let"].map((years, index) => [
      String(index + 1),
      years,
      ...GRADES.map((grade) => `${String(14 + grade + index)} 250`),
    ]),
  ]),
];
