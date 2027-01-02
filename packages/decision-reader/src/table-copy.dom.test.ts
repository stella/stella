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

afterAll(async () => {
  await unregisterDomEnvironment();
});

test("a copied table keeps its spans and emphasis, and nothing the reader added", () => {
  const table = draw(
    `<table class="t" id="a"><tbody><tr data-reader-full-row=""><td class="c" data-anchor="x" rowspan="2"><mark class="hit">Un</mark>it<a class="reader-note-ref" href="#n">1</a></td><td colspan="2"><strong class="b">Name</strong></td></tr><tr><td>m<sup>2</sup></td><td data-reader-amount="">1<br>000<span data-reader-chrome="">mark</span></td></tr></tbody></table>`,
  );
  const before = table.outerHTML;
  const { html, plain } = tableCopyContent(table);
  expect(html).toContain(
    `<td rowspan="2" style="${CELL}left">Unit</td><td colspan="2" style="${CELL}left"><strong>Name</strong></td>`,
  );
  expect(html).toContain(
    `<td style="${CELL}left">m<sup>2</sup></td><td style="${CELL}right">1<br>000</td>`,
  );
  // The place a merged cell covers stays empty.
  expect(plain).toBe("Unit\tName\n\tm2\t1 000");
  expect(table.outerHTML).toBe(before);
});

test("missing words stay visible as missing", () => {
  const table = draw(
    `<table><tbody><tr><td>fee <span data-reader-gap=""><span class="sr-only">x</span><span data-reader-chrome="">[gone]</span></span></td></tr></tbody></table>`,
  );
  expect(tableCopyContent(table).plain).toBe("fee […]");
});

test("words a spreadsheet would take for a formula stay as they are, marked as text", () => {
  const words = ["=1+1", "+ see note", "- metre", "@A1"];
  const table = draw(
    `<table><tbody><tr>${words.map((word) => `<td>${word}</td>`).join("")}<td>-5</td><td>a=b</td></tr></tbody></table>`,
  );
  const { html, plain } = tableCopyContent(table);
  expect(plain).toBe([...words, "-5", "a=b"].join("\t"));
  for (const word of words) {
    expect(html).toContain(
      `<td style="${CELL}left;mso-number-format:'\\@'">${word}</td>`,
    );
  }
  expect(html).toContain(`<td style="${CELL}left">-5</td>`);
  expect(html).toContain(`<td style="${CELL}left">a=b</td>`);
});
