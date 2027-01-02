import { isAmount } from "./table-amount.logic";
import { tableLayout } from "./table-full-row-spans.logic";

export type TableCopyContent = { html: string; plain: string };

/** What the reader adds to a table: none of it is the document's own. */
const CHROME_SELECTOR = "[data-reader-chrome], .reader-note-ref, .sr-only";
const TEXT_GAP_SELECTOR = "[data-reader-gap]";
const GAP_ELLIPSIS = "[…]";

/** What a cell keeps of its own markup; highlights and links are unwrapped. */
const KEPT_TAGS = new Set(["B", "BR", "EM", "I", "STRONG", "SUB", "SUP", "U"]);

const CELL_STYLE =
  "border:1px solid;padding:2pt 5pt;vertical-align:top;text-align:";

/**
 * A spreadsheet takes words that begin so for a formula. The words stay as
 * they are; the cell says that it holds text, in the one way Excel reads from
 * HTML. Tab-separated text has no such way and carries the words alone.
 */
const FORMULA_START = /^\s*[=+\-@]/u;
const AS_TEXT_STYLE = ";mso-number-format:'\\@'";

/** Leaves an element's words where it stood. */
const unwrap = (element: Element) => {
  for (let child = element.firstChild; child; child = element.firstChild) {
    element.before(child);
  }
  element.remove();
};

const cleanCell = (cell: HTMLTableCellElement) => {
  for (const gap of cell.querySelectorAll(TEXT_GAP_SELECTOR)) {
    gap.replaceWith(GAP_ELLIPSIS);
  }
  for (const chrome of cell.querySelectorAll(CHROME_SELECTOR)) {
    chrome.remove();
  }
  for (const element of cell.querySelectorAll("*")) {
    if (KEPT_TAGS.has(element.tagName)) {
      for (const name of element.getAttributeNames()) {
        element.removeAttribute(name);
      }
    } else {
      unwrap(element);
    }
  }
};

/** One line, whose tabs and breaks would start a new cell. */
const cellText = (cell: HTMLTableCellElement): string => {
  const copy = cell.cloneNode(true);
  if (!(copy instanceof HTMLElement)) {
    return "";
  }
  for (const lineBreak of copy.querySelectorAll("br")) {
    lineBreak.replaceWith(" ");
  }
  return copy.textContent.replaceAll(/[\t\n\r ]+/gu, " ").trim();
};

/** The columns a merged cell covers stay empty, so the rest keep theirs. */
const tabSeparated = (table: HTMLTableElement): string => {
  const rows = [...table.rows].map((row) => [...row.cells]);
  const { starts } = tableLayout(rows);
  return rows
    .map((row, rowIndex) => {
      const line: string[] = [];
      for (const [cellIndex, cell] of row.entries()) {
        const column = starts[rowIndex]?.[cellIndex] ?? line.length;
        while (line.length < column) {
          line.push("");
        }
        line.push(cellText(cell));
      }
      return line.join("\t");
    })
    .join("\n");
};

/**
 * A drawn table for Word and Excel: its cells with their spans and their own
 * emphasis.
 */
export const tableCopyContent = (drawn: HTMLTableElement): TableCopyContent => {
  const { direction } = getComputedStyle(drawn);
  const table = document.createElement("table");
  for (const section of drawn.children) {
    table.append(section.cloneNode(true));
  }
  table.dir = direction;
  table.setAttribute("style", "border-collapse:collapse");
  const isAmountCell = (cell: HTMLTableCellElement) =>
    cell.dataset["readerAmount"] !== undefined;
  for (const row of table.rows) {
    delete row.dataset["readerFullRow"];
    for (const cell of row.cells) {
      cleanCell(cell);
      const align =
        isAmountCell(cell) || direction === "rtl" ? "right" : "left";
      for (const name of cell.getAttributeNames()) {
        if (name !== "colspan" && name !== "rowspan") {
          cell.removeAttribute(name);
        }
      }
      const isText =
        FORMULA_START.test(cell.textContent) && !isAmount(cell.textContent);
      cell.setAttribute(
        "style",
        `${CELL_STYLE}${align}${isText ? AS_TEXT_STYLE : ""}`,
      );
    }
  }
  return { html: table.outerHTML, plain: tabSeparated(table) };
};
