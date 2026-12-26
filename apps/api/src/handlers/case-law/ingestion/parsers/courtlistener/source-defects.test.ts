import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { composeCourtListenerText } from "@stll/case-law-parsers/courtlistener/compose";
import { COURTLISTENER_HTML_PARSERS } from "@stll/case-law-parsers/courtlistener/html";
import { markupResidueMatchesIn } from "@stll/case-law-parsers/courtlistener/markup-residue";
import { createTextBudget } from "@stll/case-law-parsers/courtlistener/outcome";
import { selectOpinionText } from "@stll/case-law-parsers/courtlistener/select";
import { publishedTextDefects } from "@stll/case-law-parsers/courtlistener/source-defects";
import { courtListenerValidationPolicy } from "@stll/case-law-parsers/courtlistener/validation-policy";
import { validateAst } from "@stll/case-law-parsers/validate-ast";
import { assertProperty } from "@stll/property-testing";

import { opinionRow } from "@/api/handlers/case-law/ingestion/adapters/courtlistener/test-records";

const select = (html: string) =>
  selectOpinionText({
    row: opinionRow({ xml_harvard: "", html }),
    type: "020lead",
    budget: createTextBudget(),
  });

test("publisher escaped entities and literal tags remain readable and typed", () => {
  const result = select(
    "<p>The company A &amp;amp; B filed.</p><p>The email uses &amp;commat;.</p><p>The expression is &lt;n&gt;.</p>",
  );
  expect(result.status).toBe("parsed");
  if (result.status !== "parsed") {
    return;
  }
  expect(
    result.text.units.flatMap(({ blocks }) =>
      blocks.map(({ plainText }) => plainText),
    ),
  ).toEqual([
    "The company A &amp; B filed.",
    "The email uses &commat;.",
    "The expression is <n>.",
  ]);
  expect(result.sourceDefects.map(({ type }) => type)).toEqual([
    "entity-reference",
    "entity-reference",
    "literal-tag",
  ]);
  expect(
    result.attempts.some(({ reason }) => reason === "markup-residue"),
  ).toBe(false);
});

test("published text defects survive composition without rewriting wording", () => {
  const result = composeCourtListenerText([
    {
      row: opinionRow({
        xml_harvard: "",
        html: "<p>The term &amp;and; is as published.</p>",
      }),
      type: "020lead",
    },
  ]);
  expect(result.status).toBe("parsed");
  if (result.status !== "parsed") {
    return;
  }
  expect(result.blocks.at(0)?.plainText).toBe(
    "The term &and; is as published.",
  );
  expect(result.opinions.at(0)?.sourceDefects).toEqual([
    { type: "entity-reference", anchorId: "o9109419-p1" },
  ]);
});

test("actual RTF control residue is still refused", () => {
  const result = select("<p>Actual \\pard\\plain leaked.</p>");
  expect(result.status).toBe("no-usable-text");
  expect(
    result.attempts.some(({ reason }) => reason === "markup-residue"),
  ).toBe(true);
});

test.each([
  String.raw`Text \loch\hich continues.`,
  String.raw`Judgment. \pard \plain Continued text.`,
  String.raw`{\rtf1 Judgment.} Continued text.`,
  String.raw`Text {\*\generator x} continues.`,
  String.raw`\a\noise\pict\pngblip payload`,
])(
  "RTF document evidence in the sole candidate is refused as residue: %s",
  (wording) => {
    const result = selectOpinionText({
      row: opinionRow({
        xml_harvard: "",
        html_with_citations: `<p>${wording}</p>`,
      }),
      type: "020lead",
      budget: createTextBudget(),
    });
    expect(result.status).toBe("no-usable-text");
    expect(result.attempts).toContainEqual({
      format: "html_with_citations",
      structure: "html",
      reason: "markup-residue",
    });
  },
);

test("RTF residue detection finds a known chain after unknown controls", () => {
  const text = String.raw`\a\noise\pict\pngblip payload`;
  const detected = Array.from(markupResidueMatchesIn(text)).some(
    ({ rule, matched }) =>
      rule === "rtf-control" && matched === String.raw`\pict\pngblip`,
  );
  expect(detected).toBe(true);
});

// Invented OCR-shaped wording: one backslashed word is the publisher's text.
test.each([
  String.raw`Judgment. \pard Continued text.`,
  String.raw`Judgment. \fs24 Continued text.`,
  String.raw`Text\pard Continued text.`,
  String.raw`the court \vas asked to ta\modify the order`,
  String.raw`District Judge \~ said \par one \par two`,
])(
  "a lone control word in the sole candidate is kept as published: %s",
  (wording) => {
    const result = selectOpinionText({
      row: opinionRow({
        xml_harvard: "",
        html_with_citations: `<p>${wording}</p>`,
      }),
      type: "020lead",
      budget: createTextBudget(),
    });
    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") {
      return;
    }
    expect(
      result.text.units.flatMap(({ blocks }) =>
        blocks.map(({ plainText }) => plainText),
      ),
    ).toEqual([wording]);
    expect(result.sourceDefects).toEqual([]);
  },
);

test.each([
  String.raw`C:\file\temp`,
  String.raw`\\server\share\file`,
  String.raw`(C:\file\temp)`,
  String.raw`[\\server\share\file]`,
  String.raw`The literal "\n" is quoted code.`,
])("path and quoted-code escapes remain usable: %s", (literal) => {
  const wording = `The exhibit records ${literal}.`;
  const result = selectOpinionText({
    row: opinionRow({
      xml_harvard: "",
      html_with_citations: `<p>${wording}</p>`,
    }),
    type: "020lead",
    budget: createTextBudget(),
  });
  expect(result.status).toBe("parsed");
  if (result.status !== "parsed") {
    return;
  }
  expect(
    result.text.units.flatMap(({ blocks }) =>
      blocks.map(({ plainText }) => plainText),
    ),
  ).toEqual([wording]);
  expect(result.sourceDefects).toEqual([]);
});

test("courtlistener-source-attribution-rejects-injected-plain-text", async () => {
  await assertProperty(
    "courtlistener-source-attribution-rejects-injected-plain-text",
    fc.property(fc.constantFrom("<n>", "&amp;", "B".repeat(48)), (injected) => {
      const result = COURTLISTENER_HTML_PARSERS.html({
        text: "<p>The invented judgment remains readable.</p>",
        prefix: "invented",
        rowType: "020lead",
        budget: createTextBudget(),
      });
      expect(result.status).toBe("parsed");
      if (result.status !== "parsed") {
        return;
      }
      const text = {
        ...result.text,
        units: result.text.units.map((unit) => ({
          ...unit,
          blocks: unit.blocks.map((block) => ({
            ...block,
            plainText: `${block.plainText} ${injected}`,
          })),
        })),
      };
      const validation = validateAst(
        { type: "paragraphs", paragraphs: text.validationParagraphs },
        text.units.flatMap(({ blocks }) => [...blocks]),
        { sourcePolicy: courtListenerValidationPolicy },
      );
      expect(validation.stats.markupResidue.length).toBeGreaterThan(0);
      expect(publishedTextDefects(text, validation)).toBeNull();
    }),
    { numRuns: 10 },
  );
});

test.each([
  "Under Plan A v B and Exhibit C to D, Party E paid Party F and G, while H and I joined J in the invented agreement of that year.",
  "I had a dog, I had a cat, I had a horse, I had a cow, I had a goat, I had a duck, and I kept a farm.",
  `<table>${"<tr><td>Count</td><td>Y</td><td>N</td></tr>".repeat(12)}</table>`,
])(
  "many one-letter words are not spaced letters, beside a heading that is: %s",
  (body) => {
    const result = select(
      `<p>O P I N I O N</p>${body.startsWith("<") ? body : `<p>${body}</p>`}`,
    );
    expect(result).toMatchObject({ status: "parsed", sourceDefects: [] });
  },
);

test.each([
  // The letters of an evenly spaced line are closed up when it is read.
  "T h e j u d g m e n t o f t h e d i s t r i c t c o u r t i s a f f i r m e d.",
  "Th e ju d g m e nt o f th e d is t r ic t co ur t i s a f fi r m e d, a n d w e s o o r d e r.",
])("only the block printed with spaced letters is marked: %s", (spaced) => {
  const ordinary =
    "The invented appellant asks this court to set aside the judgment, and J. R. R. Marlowe, Esq., answers that a new trial was never requested below.";
  const heading = "O P I N I O N";
  const citations =
    "See Arbor Mills, Inc., 10 N. L. R. B. 1173 (1939); Cedar Works, 5 N. L. R. B. 807 (1938); Pine Co., 305 U. S. 197 (1938).";
  const result = select(
    [heading, ordinary, citations, spaced, ordinary]
      .map((paragraph) => `<p>${paragraph}</p>`)
      .join(""),
  );
  expect(result.status).toBe("parsed");
  if (result.status !== "parsed") {
    return;
  }
  const lettersOf = (text: string) => text.replace(/\s/gu, "");
  const marked = result.text.units
    .flatMap(({ blocks }) => [...blocks])
    .filter(({ plainText }) => lettersOf(plainText) === lettersOf(spaced));
  expect(marked).toHaveLength(1);
  expect(result.sourceDefects).toEqual(
    marked.map(({ anchorId }) => ({ type: "letter-spaced", anchorId })),
  );
});

test("frontmatter entity literals are preserved with typed anchors", () => {
  const result = composeCourtListenerText(
    [
      {
        row: opinionRow({
          xml_harvard: "",
          html: "<p>The invented judgment is affirmed.</p>",
        }),
        type: "020lead",
      },
    ],
    { syllabus: "The label is &quot;LABEL&quot; as published." },
  );
  expect(result.status).toBe("parsed");
  if (result.status !== "parsed") {
    return;
  }
  expect(result.textFields.syllabus).toBe(
    "The label is &quot;LABEL&quot; as published.",
  );
  expect(result.sourceDefects).toEqual([
    { type: "entity-reference", anchorId: "cl-syllabus-p1" },
  ]);
});

test("courtlistener-published-malformed-identifiers-remain-typed", async () => {
  await assertProperty(
    "courtlistener-published-malformed-identifiers-remain-typed",
    fc.property(fc.stringMatching(/^[a-f0-9]{40}$/u), (identifier) => {
      const wording = `Wallet Owner x${identifier} is as published.`;
      const result = select(`<p>${wording}</p>`);
      expect(result.status).toBe("parsed");
      if (result.status !== "parsed") {
        return;
      }
      expect(
        result.text.units.flatMap(({ blocks }) =>
          blocks.map(({ plainText }) => plainText),
        ),
      ).toEqual([wording]);
      expect(result.sourceDefects.at(0)?.type).toBe("malformed-identifier");
      expect(select(`<p>Unlabelled x${identifier} payload.</p>`).status).toBe(
        "no-usable-text",
      );
      expect(select(`<p>${wording} ${"abcdef12".repeat(5)}</p>`).status).toBe(
        "no-usable-text",
      );
    }),
    { numRuns: 20 },
  );
});

test("courtlistener-published-repeated-glyphs-remain-typed", async () => {
  await assertProperty(
    "courtlistener-published-repeated-glyphs-remain-typed",
    fc.property(
      fc.constantFrom("B", "4"),
      fc.integer({ min: 48, max: 300 }),
      (glyph, length) => {
        const wording = `Published OCR ${glyph.repeat(length)} continues.`;
        const result = select(`<p>${wording}</p>`);
        expect(result.status).toBe("parsed");
        if (result.status !== "parsed") {
          return;
        }
        expect(
          result.text.units
            .flatMap(({ blocks }) => blocks.map(({ plainText }) => plainText))
            .join(" "),
        ).toBe(wording);
        expect(result.sourceDefects.at(0)?.type).toBe("repeated-glyph");
        const binary = select(
          `<p>Payload ${glyph.repeat(length)}abcdef01 remains.</p>`,
        );
        expect(binary.status).toBe("no-usable-text");
      },
    ),
    { numRuns: 30 },
  );
});

test("courtlistener-published-entities-decode-once", async () => {
  await assertProperty(
    "courtlistener-published-entities-decode-once",
    fc.property(
      fc.oneof(
        fc
          .constantFrom(
            "amp",
            "commat",
            "and",
            "CounterClockwiseContourIntegral",
            "NotEqualTilde",
          )
          .map((name) => `&${name};`),
        fc
          .integer({ min: 65, max: 122 })
          .map((codepoint) => `&#${"0".repeat(40)}${codepoint};`),
        fc
          .integer({ min: 65, max: 122 })
          .map((codepoint) => `&#x${"0".repeat(40)}${codepoint.toString(16)};`),
      ),
      fc.integer({ min: 1, max: 8 }),
      (literal, count) => {
        const wording = Array.from(
          { length: count },
          () => `The published token ${literal} stays.`,
        ).join(" ");
        const result = select(`<p>${Bun.escapeHTML(wording)}</p>`);
        expect(result.status).toBe("parsed");
        if (result.status !== "parsed") {
          return;
        }
        expect(
          result.text.units
            .flatMap(({ blocks }) => blocks.map(({ plainText }) => plainText))
            .join(" "),
        ).toBe(wording);
        expect(result.sourceDefects.at(0)?.type).toBe("entity-reference");
      },
    ),
  );
});

test("long zero-padded numeric entities remain published literals", () => {
  const zeros = "0".repeat(40);
  for (const { escaped, literal } of [
    { escaped: `&amp;#${zeros}253;`, literal: `&#${zeros}253;` },
    { escaped: `&amp;#x${zeros}FD;`, literal: `&#x${zeros}FD;` },
  ]) {
    const wording = `The published token ${literal} stays.`;
    const result = select(`<p>The published token ${escaped} stays.</p>`);
    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") {
      continue;
    }
    expect(
      result.text.units
        .flatMap(({ blocks }) => blocks.map(({ plainText }) => plainText))
        .join(" "),
    ).toBe(wording);
    expect(result.sourceDefects.at(0)?.type).toBe("entity-reference");
  }
});

test("varying binary text outside a numeric entity remains refused", () => {
  const zeros = "0".repeat(40);
  const binary = "abcdef0123456789".repeat(3);
  const result = select(
    `<p>Entity &amp;#${zeros}253; followed by payload ${binary}.</p>`,
  );
  expect(result.status).toBe("no-usable-text");
});

test("courtlistener-large-html-retains-only-visible-text", async () => {
  await assertProperty(
    "courtlistener-large-html-retains-only-visible-text",
    fc.property(fc.integer({ min: 400, max: 800 }), (count) => {
      const wording = "The invented court preserves every word. "
        .repeat(count)
        .trim();
      const result = COURTLISTENER_HTML_PARSERS.html({
        text: `<div><p><strong>${wording}</strong></p></div>`,
        prefix: "invented",
        rowType: "020lead",
        budget: createTextBudget(),
      });
      expect(result.status).toBe("parsed");
      if (result.status !== "parsed") {
        return;
      }
      const plain = result.text.units
        .flatMap(({ blocks }) => blocks.map(({ plainText }) => plainText))
        .join(" ");
      expect(plain.length).toBeGreaterThan(5000);
      expect(plain).toBe(wording);
    }),
    { numRuns: 20 },
  );
});
