import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { COURTLISTENER_HTML_PARSERS } from "./html";
import {
  hasUnprovenBoundaries,
  unitClass,
  unrecognizedOpinionType,
} from "./opinion-class";
import { createTextBudget } from "./outcome";

for (const [row, kind] of [
  ["070rehearing", "rehearing"],
  ["060remittitur", "remittitur"],
] as const) {
  test(`${kind} has an independent scope outside the principal opinion`, () => {
    expect(unrecognizedOpinionType(kind)).toBeNull();
    for (const type of [row, "010combined"] as const) {
      expect(unitClass(type, kind, "row")).toEqual({
        body: "unknown",
        conflict: false,
        principal: false,
      });
      expect(hasUnprovenBoundaries(type, kind, "row")).toBe(false);
    }
    for (const declared of [null, "opinion"]) {
      expect(unitClass(row, declared, "row").principal).toBe(false);
    }
    expect(unitClass(row, "dissent", "nested")).toEqual({
      body: "dissent",
      principal: false,
      conflict: false,
    });
    expect(unitClass("020lead", kind, "row").conflict).toBe(true);
    expect(unitClass(row, "majority", "row").conflict).toBe(true);
    expect(hasUnprovenBoundaries("020lead", kind, "row")).toBe(true);
  });
}

test("unrelated procedural labels cannot resolve each other", () => {
  expect(unitClass("060remittitur", "rehearing", "row").conflict).toBe(true);
  expect(unrecognizedOpinionType("other-stage")).toBe("other-stage");
});

const parse = (text: string) =>
  COURTLISTENER_HTML_PARSERS.html_with_citations({
    text,
    prefix: "o1",
    rowType: "010combined",
    budget: createTextBudget(),
  });

const prose = (text: string) => {
  const value = parse(text);
  expect(value.status).toBe("parsed");
  return value.status === "parsed"
    ? value.text.units
        .flatMap((unit) => unit.blocks.map((block) => block.plainText))
        .join(" ")
        .replace(/\s+/gu, " ")
        .trim()
    : "";
};

const wrap = (text: string) =>
  `<div>${text
    .split("\n")
    .map(
      (line) =>
        `<p class="para0"><span class="span0">${line.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</span></p>`,
    )
    .join("\n")}</div>`;
const nav =
  '<div align="center">\n<form method="LINK" action="../../slipidx/at_2_idxtable.shtml">\n<input type="submit" value="Return to Decision List">\n</form>\n</div>';

test("a wrapped opinion retains its body and printed punctuation once", async () => {
  await assertProperty(
    "a wrapped opinion retains its body and printed punctuation once",
    fc.property(fc.nat(), fc.boolean(), (number, page) => {
      const body = `<p>The <i>order</i> under &#167; ${number} is affirmed.</p>`;
      const source = page
        ? `<HTML>\n<HEAD><TITLE>Order</TITLE><STYLE>p {font-size:larger}</STYLE></HEAD>\n<BODY>\n${body}\n${nav}\n</BODY>\n</HTML>`
        : `<partyblock>\n${body}\n${nav}\n</partyblock>`;
      expect(prose(wrap(source))).toBe(
        `The order under § ${number} is affirmed.`,
      );
    }),
  );
});

test("a quotation of markup never proves a wrapped opinion", () => {
  expect(prose(wrap("See <a true artist> and <i>words</i>."))).toBe(
    "See <a true artist> and <i>words</i>.",
  );
  expect(prose(wrap("<partyblock>Quoted</partyblock>"))).toContain(
    "<partyblock>",
  );
  const example = `<partyblock><p>Definition: <a true artist>.</p>${nav}</partyblock>`;
  expect(prose(wrap(example))).toContain("<a true artist>");
});

test("extra text inside a return form cannot be discarded", () => {
  const form = nav.replace("</form>", "Keep this finding.</form>");
  const value = parse(wrap(`<partyblock><p>Order.</p>${form}</partyblock>`));
  if (value.status === "parsed") {
    expect(value.text.validationParagraphs.join(" ")).toContain(
      "Keep this finding.",
    );
  } else {
    expect(value.status).toBe("unusable");
  }
});

test("only a reporter's encoded uppercase name separator is unwrapped", () => {
  const heading = '<p class="case_cite">1 Rep. 2</p>';
  const authors = "<p>ALPHA &amp;AMP; BETA, GAMMA. &amp;AMP; DELTA.</p>";
  expect(prose(heading + authors)).toBe(
    "1 Rep. 2 ALPHA & BETA, GAMMA. & DELTA.",
  );
  expect(prose(authors)).toContain("ALPHA &AMP; BETA");
  expect(
    prose(`${heading}<p>Literal: &amp;AMP; and &amp;lt;i&amp;gt;</p>`),
  ).toContain("Literal: &AMP; and &lt;i&gt;");
});
