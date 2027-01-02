import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { tableCopyContent } from "./table-copy";

GlobalRegistrator.register();

const draw = (html: string) => {
  const root = document.createElement("div");
  // safe-html: a literal of this file.
  root.innerHTML = html;
  document.body.replaceChildren(root);
  const table = root.querySelector("table");
  if (table === null) {
    throw new TypeError("The fixture draws no table");
  }
  return table;
};

const CELL = "border:1px solid;padding:2pt 5pt;vertical-align:top;text-align:";
/** A cell that no spreadsheet reads as a number, a date or a formula. */
const TEXT = ";mso-number-format:'\\@'";

/** One row of cells, copied. */
const copyRow = (cells: readonly string[]) =>
  tableCopyContent(
    draw(
      `<table><tbody><tr>${cells.map((cell) => `<td>${cell}</td>`).join("")}</tr></tbody></table>`,
    ),
    "law",
  );

afterAll(async () => {
  await unregisterDomEnvironment();
});

test("a copied table keeps its spans and emphasis, and nothing the reader added", () => {
  const table = draw(
    `<table class="t" id="a"><tbody><tr data-reader-full-row=""><td class="c" data-anchor="x" rowspan="2"><mark class="hit">Un</mark>it</td><td colspan="2"><strong class="b">Name</strong></td></tr><tr><td>m<sup>2</sup></td><td data-reader-amount="">1<br>000<span data-reader-chrome="">mark</span></td></tr></tbody></table>`,
  );
  const before = table.outerHTML;
  const { html, plain } = tableCopyContent(table, "law");
  expect(html).toContain(
    `<td rowspan="2" style="${CELL}left${TEXT}">Unit</td><td colspan="2" style="${CELL}left${TEXT}"><strong>Name</strong></td>`,
  );
  expect(html).toContain(
    `<td style="${CELL}left${TEXT}">m<sup>2</sup></td><td style="${CELL}right">1<br>000</td>`,
  );
  // The place a merged cell covers stays empty.
  expect(plain).toBe("Unit\tName\n\tm2\t1 000");
  expect(table.outerHTML).toBe(before);
});

test("missing words stay visible as missing", () => {
  const table = draw(
    `<table><tbody><tr><td>fee <span data-reader-gap=""><span class="sr-only">x</span><span data-reader-chrome="">[gone]</span></span></td></tr></tbody></table>`,
  );
  expect(tableCopyContent(table, "law").plain).toBe("fee […]");
});

test("struck out and new words are never one wording", () => {
  const label = (word: string) =>
    `<span class="sr-only" data-reader-chrome="" data-reader-change-label="">${word} </span>`;
  const { html, plain } = copyRow([
    `<del class="x">${label("Deleted:")}5 000</del><ins>${label("Inserted:")}6 000</ins> Kč`,
    // A search match cuts one change into pieces.
    `<del>${label("Deleted:")}one </del><del><mark>two</mark></del> three`,
    `<ins>${label("Inserted:")}7</ins>`,
  ]);
  expect(html).toContain(
    `<td style="${CELL}left${TEXT}"><del>5 000</del> <ins>6 000</ins> Kč</td>`,
  );
  expect(html).toContain("<del>one </del><del>two</del> three");
  // A number alone that is new is still no plain number.
  expect(html).toContain(`<td style="${CELL}left${TEXT}"><ins>7</ins></td>`);
  expect(plain).toBe(
    "[Deleted: 5 000] [Inserted: 6 000] Kč\t[Deleted: one two] three\t[Inserted: 7]",
  );
});

test("characters the page does not draw are not copied", () => {
  const { html, plain } = copyRow([
    `a<span class="hidden" data-reader-elided="blank">____</span>b`,
  ]);
  expect(html).toContain(">ab</td>");
  expect(plain).toBe("ab");
});

test("the mark of a note stays raised, and apart from what it stands behind", () => {
  const link = (mark: string) =>
    `<a class="reader-note-ref" href="#n">${mark}</a>`;
  const { html, plain } = copyRow([
    `12 720${link("1)")}`,
    `Rate${link("2)")}`,
    `Fee <span class="reader-note-ref">3</span>`,
    `Tax<sup data-script-role="note-mark">${link("4")}</sup>, paid`,
    "10<sup>25</sup>",
  ]);
  expect(html).toContain(
    `<td style="${CELL}left${TEXT}">12 720<sup>1)</sup></td><td style="${CELL}left${TEXT}">Rate<sup>2)</sup></td><td style="${CELL}left${TEXT}">Fee <sup>3</sup></td><td style="${CELL}left${TEXT}">Tax<sup>4</sup>, paid</td>`,
  );
  expect(plain).toBe("12 720 1)\tRate 2)\tFee 3\tTax 4, paid\t10^25");
});

test("raised figures are written as in a selection of the same document", () => {
  const table = draw(
    "<table><tbody><tr><td>103 V<sup>2,65</sup></td></tr></tbody></table>",
  );
  expect(tableCopyContent(table, "law").plain).toBe("103 V^2,65");
  expect(tableCopyContent(table, "search").plain).toBe("103 V2,65");
});

test("a picture leaves its name in the copy", () => {
  const { html, plain } = copyRow([
    `<span role="img" aria-label="[Image]"><span class="sr-only" aria-hidden="true">x</span><span data-reader-chrome="">[Image]</span></span>`,
  ]);
  expect(html).toContain(">[Image]</td>");
  expect(plain).toBe("[Image]");
});

test("only an amount is left for a spreadsheet to read as a number", () => {
  const words = [
    "=1+1",
    "+ see note",
    "- metre",
    "@A1",
    "1/2",
    "5-10",
    "0101",
    "1.5",
    "31.12.2026",
    "4. 3.",
    "(1)",
    "(2)",
    "+5",
    "a=b",
    "Unit",
  ];
  const amounts = ["-5", "1 000,50", "12.50", "0,5", "120 000 Kč", "19 %"];
  const { html, plain } = copyRow([...words, ...amounts, ""]);
  // Tab-separated text has no way to say it, and keeps the words.
  expect(plain).toBe([...words, ...amounts, ""].join("\t"));
  for (const word of words) {
    expect(html).toContain(`<td style="${CELL}left${TEXT}">${word}</td>`);
  }
  for (const amount of [...amounts, ""]) {
    expect(html).toContain(`<td style="${CELL}left">${amount}</td>`);
  }
});
