import { flattenInlineText } from "@stll/legal-ast/inline";
import { GAP_ELLIPSIS } from "@stll/legal-ast/text-gap";

import { drawnInlines } from "./drawn-inlines";
import { isSpreadsheetNumber } from "./table-amount.logic";
import { tableLayout } from "./table-full-row-spans.logic";

export type TableCopyContent = { html: string; plain: string };

/** How plain text writes raised and lowered runs: as a selection of the same
 *  document does. */
export type TableCopyProjection = "law" | "search";

/** What the reader adds to a table: none of it is the document's own. */
const CHROME_SELECTOR = "[data-reader-chrome], .sr-only";
/** Kept in the page for offsets, and not drawn. */
const ELIDED_SELECTOR = "[data-reader-elided]";
const TEXT_GAP_SELECTOR = "[data-reader-gap]";
/** A picture of the source, which the reader names instead of showing. */
const PICTURE_SELECTOR = '[role="img"][aria-label]';
const NOTE_REF_SELECTOR = ".reader-note-ref";
const NOTE_MARK_SELECTOR = `${NOTE_REF_SELECTOR}, sup[data-script-role="note-mark"]`;
const CHANGE_LABEL_SELECTOR = "[data-reader-change-label]";

/** What a cell keeps of its own markup; highlights and links are unwrapped. */
const KEPT_TAGS = new Set([
  "B",
  "BR",
  "DEL",
  "EM",
  "I",
  "INS",
  "STRONG",
  "SUB",
  "SUP",
  "U",
]);

const CELL_STYLE =
  "border:1px solid;padding:2pt 5pt;vertical-align:top;text-align:";

/**
 * A spreadsheet reads what it can as a number, a date or a formula. The words
 * stay as they are; the cell says that it holds text, in the one way Excel
 * reads from HTML. Tab-separated text has no such way and carries the words
 * alone.
 */
const AS_TEXT_STYLE = ";mso-number-format:'\\@'";
/** Digits that differ in height or standing are not one number. */
const MIXED_DIGITS_SELECTOR = "del, ins, sub, sup";

/** Leaves an element's words where it stood. */
const unwrap = (element: Element) => {
  for (let child = element.firstChild; child; child = element.firstChild) {
    element.before(child);
  }
  element.remove();
};

/**
 * Plain text strikes nothing out, so each changed run stands in brackets
 * behind the reader's own word for the change. One change can be drawn in
 * several pieces, of which only the first has that word.
 */
const nameChanges = (cell: HTMLElement) => {
  let close: Text | null = null;
  for (const change of cell.querySelectorAll("del, ins")) {
    const label = change.querySelector(CHANGE_LABEL_SELECTOR);
    if (label !== null || close === null) {
      change.before(" ");
      change.prepend(`[${label?.textContent ?? ""}`);
      close = document.createTextNode("] ");
      label?.remove();
    }
    change.append(close);
  }
};

/** Takes out what the page adds, and writes out what it only shows. */
const cleanCell = (cell: HTMLElement) => {
  for (const elided of cell.querySelectorAll(ELIDED_SELECTOR)) {
    elided.remove();
  }
  for (const gap of cell.querySelectorAll(TEXT_GAP_SELECTOR)) {
    gap.replaceWith(GAP_ELLIPSIS);
  }
  for (const picture of cell.querySelectorAll(PICTURE_SELECTOR)) {
    picture.replaceWith(picture.getAttribute("aria-label") ?? "");
  }
  for (const chrome of cell.querySelectorAll(CHROME_SELECTOR)) {
    chrome.remove();
  }
};

const cleanMarkup = (cell: HTMLElement) => {
  for (const note of cell.querySelectorAll(NOTE_REF_SELECTOR)) {
    // The page raises it by its style, which does not come along.
    if (note.closest("sup") === null && note.querySelector("sup") === null) {
      const raised = document.createElement("sup");
      for (const child of [...note.childNodes]) {
        raised.append(child);
      }
      note.append(raised);
    }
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
  // Two wordings side by side would read as one where the marks are lost.
  for (const inserted of cell.querySelectorAll("del + ins")) {
    if (inserted.previousSibling instanceof Element) {
      inserted.before(" ");
    }
  }
};

/** One line, whose tabs and breaks would start a new cell. */
const cellText = (
  drawn: HTMLTableCellElement,
  projection: TableCopyProjection,
): string => {
  const cell = document.createElement("div");
  for (const node of drawn.childNodes) {
    cell.append(node.cloneNode(true));
  }
  nameChanges(cell);
  cleanCell(cell);
  for (const note of cell.querySelectorAll(NOTE_REF_SELECTOR)) {
    const raised = note.closest("sup");
    if (raised !== null) {
      raised.dataset["scriptRole"] = "note-mark";
    }
  }
  for (const mark of cell.querySelectorAll(NOTE_MARK_SELECTOR)) {
    if (!mark.parentElement?.closest(NOTE_MARK_SELECTOR)) {
      mark.before(" ");
    }
  }
  return flattenInlineText(drawnInlines(cell), projection)
    .replaceAll(/[\t\n\r ]+/gu, " ")
    .trim();
};

/** The columns a merged cell covers stay empty, so the rest keep theirs. */
const tabSeparated = (
  table: HTMLTableElement,
  projection: TableCopyProjection,
): string => {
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
        line.push(cellText(cell, projection));
      }
      return line.join("\t");
    })
    .join("\n");
};

/**
 * A drawn table for Word and Excel: its cells with their spans and their own
 * emphasis.
 */
export const tableCopyContent = (
  drawn: HTMLTableElement,
  projection: TableCopyProjection,
): TableCopyContent => {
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
      cleanMarkup(cell);
      const align =
        isAmountCell(cell) || direction === "rtl" ? "right" : "left";
      for (const name of cell.getAttributeNames()) {
        if (name !== "colspan" && name !== "rowspan") {
          cell.removeAttribute(name);
        }
      }
      const words = cell.textContent.trim();
      const isText =
        words !== "" &&
        (cell.querySelector(MIXED_DIGITS_SELECTOR) !== null ||
          !isSpreadsheetNumber(words));
      cell.setAttribute(
        "style",
        `${CELL_STYLE}${align}${isText ? AS_TEXT_STYLE : ""}`,
      );
    }
  }
  return { html: table.outerHTML, plain: tabSeparated(drawn, projection) };
};
