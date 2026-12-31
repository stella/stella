import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { visibleHtmlText } from "@stll/case-law-parsers/visible-html-text";
import { load } from "@stll/html";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import { escapeStrayMarks } from "./stray-marks";

const settled = (markup: string): string => {
  const escaped = escapeStrayMarks(markup);
  return escaped.status === "settled"
    ? escaped.markup
    : panic("The stray marks are not settled");
};

const visible = (markup: string) => {
  const $ = load(settled(markup));
  return visibleHtmlText($("body")).replace(/\s+/gu, " ").trim();
};

// Generated markup is read by the parser and the retention projection in
// us-courtlistener-stray-marks.property.test.ts.
describe("a < that opens no tag stays text", () => {
  test.each([
    ["<p><S=12 (2) Notice held sufficient.</p>", "<S=12 (2) Notice held"],
    ["<p>Goods, <fcc., were landed.</p>", "Goods, <fcc., were landed."],
    ["<p>Held <g^For another rule see below.</p>", "<g^For another rule"],
    ["<p>Held <gs3For another rule see below.</p>", "<gs3For another rule"],
    ["<p>Held <S=> valid.</p>", "Held <S=> valid."],
    ["<p>Bound <by one fixed rule.</p>", "Bound <by one fixed rule."],
    ["<p>Suit <l at law, the record stands> again.</p>", "<l at law, the"],
    ["<p>Suit <l at law> again.</p>", "Suit <l at law> again."],
    ["<p>Posted at <http://example.org/a/b> today.</p>", "<http://example.org"],
    ["<p>Where a <b the claim fails", "Where a <b the claim fails"],
    ['<p>See <foo bar="baz</p><p>Held "a > b".</p>', '<foo bar="bazHeld "a'],
    ['<p>See <p title="baz</p><p>Held.</p>', '<p title="bazHeld.'],
    ["<p>Posted at <http://example.org> today.</p>", "<http://example.org>"],
    ["<p>Posted at <http://example.org/> today.</p>", "<http://example.org/>"],
    ["<p>Notice <gss> held sufficient.</p>", "Notice <gss> held"],
    ["<p>Notice <grr> held sufficient.</p>", "Notice <grr> held"],
    ["<p>Notice <gcz> held sufficient.</p>", "Notice <gcz> held"],
    ["See <lin Smith v. Jones, 1 U.S. 1", "See <lin Smith v. Jones, 1 U.S. 1"],
    ["<p>Suit <custom-mark wide>over land.</p>", "Suit <custom-mark wide>over"],
  ])("%s", (markup, kept) => {
    expect(visible(markup)).toContain(kept);
  });

  test.each([
    '<p class=plain id=\\"b1-2\\">Text.</p>',
    '<p title="a > b">Text.</p>',
    '<p title="a < b">Text.</p>',
    '<p title="a<b">Order affirmed.</p>',
    '<p title="a > b <c>">Text.</p>',
    '<custom-mark title="<p>x</p>" wide tall>Text.</custom-mark>',
    "<custom-mark wide/ >Text.</custom-mark>",
    '<div hidden inert title="<!--">A</div><p>Order affirmed.</p>',
    '<a href="x"class="y">Text.</a>',
    "<center>Text.<br clear=all><hr noshade></center>",
    "<table><tr><td nowrap>Text.</table>",
    '<page-number label="3">*3</page-number>Text.',
    "<custom-mark kind=x wide>Text.</custom-mark>",
    '<p title="lost<p>Held "yes > end',
    "<p>Text.<p>More.<br/><img src='a.png'>",
  ])("a tag is left as it is: %s", (markup) => {
    expect(settled(markup)).toBe(markup);
  });
});

/** Anything but the quote around it, with what reads as a tag outside one. */
const quotedValue = fc
  .array(
    fc.constantFrom(
      "<",
      ">",
      "<b",
      "<p>",
      "</p>",
      "</span>",
      "/",
      "=",
      " ",
      "a",
    ),
    { maxLength: 8 },
  )
  .map((parts) => parts.join(""));
const element = fc
  .record({
    name: fc.constantFrom("p", "span", "a", "made-up"),
    attributes: fc.array(
      fc.record({
        quote: fc.constantFrom('"', "'"),
        value: quotedValue,
      }),
      { maxLength: 4 },
    ),
    text: fc.constantFrom("Order affirmed.", "1 &lt; 2", ""),
  })
  .map(({ attributes, name, text }) => {
    const printed = attributes.map(
      ({ quote, value }, at) => ` data-${at}=${quote}${value}${quote}`,
    );
    return `<${name}${printed.join("")}>${text}</${name}>`;
  });

test(
  "valid markup stays byte for byte, whatever its quoted values hold",
  async () => {
    await assertProperty(
      "valid markup stays byte for byte, whatever its quoted values hold",
      fc.property(
        fc.array(element, { minLength: 1, maxLength: 6 }),
        (elements) => {
          const markup = elements.join(" ");
          expect(settled(markup)).toBe(markup);
        },
      ),
      { numRuns: 500 },
    );
  },
  propertyTestTimeout(20_000),
);

test("an unfinished start before another tag keeps the printed words", () => {
  for (const name of [
    ..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ".split(""),
    "strong",
    "span",
    "summary",
    "unknown",
  ]) {
    for (const tail of ["</p>", "<br></p>", "<em></em></p>"]) {
      const printed = `Held <${name} truly bound`;
      expect(visible(`<p>${printed}${tail}`)).toBe(printed);
    }
  }
});
