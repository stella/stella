import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { COURTLISTENER_HTML_PARSERS } from "./html";
import {
  DOM_OPINION_TYPES,
  hasUnprovenBoundaries,
  unitClass,
  unrecognizedOpinionType,
} from "./opinion-class";
import { createTextBudget } from "./outcome";
import { isOpinionType, OPINION_TYPES } from "./vocabulary";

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
  expect(prose(wrap(`<partyblock><p>Order.</p>${nav}</partyblock>`))).toBe(
    "Order.",
  );
  const source = wrap(`<partyblock><p>Order.</p>${form}</partyblock>`);
  expect(prose(source)).toContain("Keep this finding.");
  const value = parse(source);
  expect(
    value.status === "parsed" ? value.text.validationParagraphs.join(" ") : "",
  ).toContain("Keep this finding.");
});

test("encoded entities do not authorize an extra decoding pass", () => {
  const value = "<p>ALPHA &amp;AMP; BETA</p>";
  for (const prefix of ["", '<p class="case_cite">1 Rep.</p>']) {
    expect(parse(prefix + value).status).toBe("unusable");
  }
  expect(prose("<p>A &amp; B.</p>")).toBe("A & B.");
});

test("no separate declaration can become court reasoning", () => {
  const separate = new Set([
    "030concurrence",
    "035concurrenceinpart",
    "040dissent",
    "concur",
    "concurrence",
    "concurring-in-part-and-dissenting-in-part",
    "dissent",
  ]);
  for (const row of Object.keys(OPINION_TYPES).filter(isOpinionType)) {
    for (const element of [...DOM_OPINION_TYPES, null, "unclassified"]) {
      for (const position of ["row", "nested", "sibling"] as const) {
        const unit = unitClass(row, element, position);
        const context = JSON.stringify({ row, element, position });
        if (separate.has(row) || (element !== null && separate.has(element))) {
          expect(unit.body, context).not.toBe("argumentation");
          expect(unit.principal, context).toBe(false);
        }
        if (position === "sibling" || element === "dissent") {
          expect(unit.body, context).toBe(
            element === "dissent" ? "dissent" : "unknown",
          );
          expect(unit.principal, context).toBe(false);
        }
        if (
          separate.has(row) &&
          element !== null &&
          ["majority", "plurality", "unanimous", "on-the-merits"].includes(
            element,
          )
        ) {
          expect(unit, context).toEqual({
            body: "unknown",
            conflict: true,
            principal: false,
          });
        }
      }
    }
  }
});
