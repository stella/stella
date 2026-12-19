import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { visibleHtmlText } from "@stll/case-law-parsers/visible-html-text";
import { load } from "@stll/html";
import { assertProperty } from "@stll/property-testing";

import { readFrontMatter } from "./front-matter";
import { createTextBudget } from "./outcome";
import { escapeStrayMarks } from "./stray-marks";

const visible = (markup: string) => {
  const $ = load(escapeStrayMarks(markup));
  return visibleHtmlText($("body")).replace(/\s+/gu, " ").trim();
};

describe("a < that opens no tag stays text", () => {
  test.each([
    ["<p><S=12 (2) Notice held sufficient.</p>", "<S=12 (2) Notice held"],
    ["<p>Goods, <fcc., were landed.</p>", "Goods, <fcc., were landed."],
    ["<p>Held <g^For another rule see below.</p>", "<g^For another rule"],
    ["<p>Held <gs3For another rule see below.</p>", "<gs3For another rule"],
    ["<p>Held <S=> valid.</p>", "Held <S=> valid."],
    ["<p>Bound <by one fixed rule.</p>", "Bound <by one fixed rule."],
    ["<p>Suit <l at law, the record stands> again.</p>", "<l at law, the"],
    ["<p>Posted at <http://example.org/a/b> today.</p>", "<http://example.org"],
    ["<p>Where a <b the claim fails", "Where a <b the claim fails"],
  ])("%s", (markup, kept) => {
    expect(visible(markup)).toContain(kept);
  });

  test.each([
    '<p class=plain id=\\"b1-2\\">Text.</p>',
    '<p title="a > b <c>">Text.</p>',
    "<center>Text.<br clear=all><hr noshade></center>",
    "<table><tr><td nowrap>Text.</table>",
    '<page-number label="3">*3</page-number>Text.',
    '<custom-mark kind="x">Text.',
    "<custom-mark>Text.",
    "<p>Text.<p>More.<br/><img src='a.png'>",
  ])("a tag is left as it is: %s", (markup) => {
    expect(escapeStrayMarks(markup)).toBe(markup);
  });
});

const word = fc.constantFrom("notice", "held", "goods", "record", "stands");
const words = fc
  .array(word, { minLength: 1, maxLength: 6 })
  .map((parts) => parts.join(" "));
const strayMark = fc.constantFrom(
  "<S=7 ",
  "<fcc., ",
  "<g^For ",
  "<gs3For ",
  "<by ",
  "<S=>",
  "<g=»",
);
const run = fc.oneof(
  words.map((text) => ({ markup: ` ${text} `, text })),
  words.map((text) => ({ markup: ` <em>${text}</em> `, text })),
  fc.tuple(strayMark, words).map(([mark, text]) => ({
    markup: ` ${mark}${text} `,
    text: `${mark}${text}`,
  })),
);
const paragraph = fc.array(run, { minLength: 1, maxLength: 5 });

test("every word beside a stray mark reaches the front matter", () => {
  assertProperty(
    "every word beside a stray mark reaches the front matter",
    fc.property(
      fc.array(paragraph, { minLength: 1, maxLength: 4 }),
      fc.constantFrom("headnotes", "syllabus", "summary", "headmatter"),
      fc.boolean(),
      (paragraphs, field, plain) => {
        const source = paragraphs
          .map((runs) => {
            const body = runs
              .map(({ markup, text }) => (plain ? ` ${text} ` : markup))
              .join("");
            return plain ? body : `<p>${body}</p>`;
          })
          .join("\n");
        const read = readFrontMatter({
          budget: createTextBudget(),
          source: { [field]: source },
        });
        expect(read.status).toBe("parsed");
        const shown =
          read.status === "parsed"
            ? read.fields.map((each) => each.visible).join(" ")
            : "";
        const compact = (text: string) => text.replace(/\s+/gu, "");
        expect(compact(shown)).toBe(
          compact(
            paragraphs
              .flat()
              .map(({ text }) => text)
              .join(" "),
          ),
        );
      },
    ),
  );
});
