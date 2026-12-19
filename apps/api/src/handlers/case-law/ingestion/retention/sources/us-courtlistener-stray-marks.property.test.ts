import { panic } from "better-result";
import { expect, test } from "bun:test";
import fc from "fast-check";

import { encodeSourceRawEnvelope } from "@stll/case-law-ingestion-core/source-raw-envelope";
import { composeFrontMatter } from "@stll/case-law-parsers/courtlistener/front-matter";
import { createTextBudget } from "@stll/case-law-parsers/courtlistener/outcome";
import { load } from "@stll/html";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import { clusterRow } from "@/api/handlers/case-law/ingestion/adapters/courtlistener/test-records";
import { usCourtlistenerRetention } from "@/api/handlers/case-law/ingestion/retention/sources/us-courtlistener";

/** Markup as the publisher prints it, and the words a reader sees of it. */
type Printed = { readonly markup: string; readonly text: string };

const words = fc
  .array(fc.constantFrom("notice", "held", "goods", "record", "stands"), {
    minLength: 1,
    maxLength: 6,
  })
  .map((parts) => parts.join(" "));

/** Signs that open no tag, whatever words follow them. */
const strayMark = fc.constantFrom(
  "<S=7 ",
  "<fcc., ",
  "<g^For ",
  "<gs3For ",
  "<by ",
  "<S=>",
  "<g=»",
  "<l at law ",
  "<l at law, the rule> ",
  "<http://example.org/a/b> ",
  '<foo bar="',
  "<foo wide/open ",
);

/** A start tag that lost a closing quote: it runs on to the next one. */
const unclosedQuote = fc
  .tuple(fc.constantFrom("p", "span", "foo"), words, words, words)
  .map(([name, lost, inner, after]): Printed => ({
    markup: ` <${name} title="${lost}<p>${inner} "${after} > `,
    text: `<${name} title="${lost}${inner} "${after} >`,
  }));

/** Tags around words; what their attributes hold is no text. */
const tag = fc.constantFrom(
  ["<em>", "</em>"],
  ['<span title="a < b">', "</span>"],
  ['<span title="a > b" lang=en>', "</span>"],
  ["<span title='say \"a\"' hidden>", "</span>"],
  ["<a name=x>", "</a>"],
  ["<custom-mark wide>", ""],
  ['<custom-mark kind="x" wide>', ""],
  ['<custom-mark kind="x"wide>', ""],
  ["<custom-mark wide/ >", ""],
  ["<custom-mark / wide / >", ""],
  ["<custom-mark /wide>", ""],
  ["<br clear=all>", ""],
);

const run = fc.oneof(
  words.map((text): Printed => ({ markup: ` ${text} `, text })),
  fc.tuple(tag, words).map(([[opening = "", closing = ""], text]): Printed => ({
    markup: ` ${opening}${text}${closing} `,
    text,
  })),
  fc.tuple(strayMark, words).map(([mark, text]): Printed => ({
    markup: ` ${mark}${text} `,
    text: `${mark}${text}`,
  })),
  unclosedQuote,
);
const paragraphs = fc.array(fc.array(run, { minLength: 1, maxLength: 5 }), {
  minLength: 1,
  maxLength: 4,
});

const compact = (text: string): string => text.replaceAll(/\s+/gu, "");

const projected = async (column: string, value: string): Promise<string> => {
  if (usCourtlistenerRetention.type !== "checked") {
    return panic("CourtListener decisions are checked");
  }
  const projection = await usCourtlistenerRetention.project(
    encodeSourceRawEnvelope({
      "cl-cluster": JSON.stringify(clusterRow({ [column]: value })),
      "cl-opinions": "[]",
    }),
    { sourceRawObjects: {} },
  );
  return projection.type === "source" && typeof projection.source === "string"
    ? load(projection.source)("body").text()
    : panic("The front matter was not projected as markup");
};

test(
  "the parser and the retention projection read the same words beside a stray mark",
  async () => {
    await assertProperty(
      "the parser and the retention projection read the same words beside a stray mark",
      fc.asyncProperty(
        paragraphs,
        fc.constantFrom("headnotes", "syllabus", "summary", "headmatter"),
        async (printed, field) => {
          const source = printed
            .map(
              (runs) => `<p>${runs.map(({ markup }) => markup).join("")}</p>`,
            )
            .join("\n");
          const expected = compact(
            printed
              .flat()
              .map(({ text }) => text)
              .join(" "),
          );
          const read = composeFrontMatter({
            budget: createTextBudget(),
            existing: [],
            source: { [field]: source },
          });
          if (read.status !== "parsed") {
            panic(`The front matter is ${read.status}`);
          }
          expect(
            compact(read.blocks.map(({ plainText }) => plainText).join(" ")),
          ).toBe(expected);
          expect(compact(await projected(field, source))).toBe(expected);
        },
      ),
      { numRuns: 300 },
    );
  },
  propertyTestTimeout(30_000),
);
