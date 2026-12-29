/**
 * Every character and inline element RIS can print survives into the AST
 * and its plain text, whatever order a decision prints them in.
 */
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { parseRisDecisionXml as uncheckedParseRisDecisionXml } from "@stll/case-law-parsers/at-ris";
import {
  normalizeInlineLayout,
  readRisContent,
  RIS_ELEMENTS,
} from "@stll/case-law-parsers/at-ris-markup";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { load } from "@stll/html";
import type { Inline } from "@stll/legal-ast/document-ast";
import { IMAGE_PLACEHOLDER } from "@stll/legal-ast/inline";
import {
  assertProperty,
  propertyConfig,
  propertySeed,
} from "@stll/property-testing";

const parseRisDecisionXml = guardParser(uncheckedParseRisDecisionXml);

const config = (numRuns: number) =>
  propertyConfig({ numRuns, seed: propertySeed() });

/** What a fragment prints once markup is read, as non-space characters. */
type Fragment = { xml: string; printed: string; inline: string | undefined };

const word = fc.constantFrom("Recht", "Zeit", "Revision", "Bescheid", "Antrag");

const wordFragment = word.map((text): Fragment => ({
  xml: text,
  printed: text,
  inline: undefined,
}));

/** Text that reaches the XML as an entity: the parser must decode it. */
const entityFragment = fc
  .constantFrom(
    { xml: "&amp;", printed: "&" },
    { xml: "&lt;", printed: "<" },
    { xml: "&gt;", printed: ">" },
    { xml: "&#167;", printed: "§" },
  )
  .map((entity): Fragment => ({ ...entity, inline: undefined }));

/** Every empty element that prints a character, derived from the table. */
const CHARACTER_ELEMENTS = Object.entries(RIS_ELEMENTS).flatMap(
  ([name, spec]) =>
    spec.type === "character" && spec.text.trim() !== ""
      ? [{ name, text: spec.text }]
      : [],
);

const characterFragment = fc
  .constantFrom(...CHARACTER_ELEMENTS)
  .map(({ name, text }): Fragment => ({
    xml: `<${name} />`,
    printed: text,
    inline: undefined,
  }));

const MARKS = [
  { name: "b", inline: "bold" },
  { name: "i", inline: "italic" },
  { name: "u", inline: "underline" },
  { name: "super", inline: "superscript" },
  { name: "sub", inline: "subscript" },
] as const;

const markFragment = fc
  .tuple(fc.constantFrom(...MARKS), word)
  .map(([mark, text]): Fragment => ({
    xml: `<${mark.name}>${text}</${mark.name}>`,
    printed: text,
    inline: mark.inline,
  }));

const pictureFragment = word.map((name): Fragment => ({
  xml: `<binary nr="1"><src>/Dokumente/Bvwg/X/${name}.png</src></binary>`,
  printed: IMAGE_PLACEHOLDER.text,
  inline: undefined,
}));

const fragments = fc.array(
  fc.oneof(
    wordFragment,
    entityFragment,
    characterFragment,
    markFragment,
    pictureFragment,
  ),
  { minLength: 1, maxLength: 12 },
);

const separators = fc.constantFrom(" ", "  ", "\n");

const inlineTypes = (inlines: readonly Inline[]): string[] =>
  inlines.flatMap((inline) => [
    inline.type,
    ...("children" in inline ? inlineTypes(inline.children) : []),
  ]);

const nonSpace = (text: string): string => text.replaceAll(/[\s ]/gu, "");

describe("RIS fragments", () => {
  test("every printed character and inline element survives", async () => {
    await assertProperty(
      "every printed character and inline element survives",
      fc.property(fragments, separators, (parts, separator) => {
        const xml = `<risdok><nutzdaten><abschnitt><absatz ct="text">${parts
          .map(({ xml: part }) => part)
          .join(separator)}</absatz></abschnitt></nutzdaten></risdok>`;
        const parsed = parseRisDecisionXml({
          sourceDocumentId: "doc",
          caseNumber: "1",
          ecli: undefined,
          court: "court",
          decisionDate: undefined,
          decisionType: undefined,
          sourceUrl: undefined,
          xml,
        }).unwrap();

        const [block] = parsed.documentAst.blocks;
        expect(parsed.documentAst.blocks).toHaveLength(1);
        expect(parsed.unknownElements).toEqual([]);
        expect(parsed.textFidelity).toBeUndefined();
        expect(parsed.embeddedFiles).toHaveLength(
          parts.filter(({ xml: part }) => part.startsWith("<binary")).length,
        );
        expect(nonSpace(block?.plainText ?? "")).toBe(
          nonSpace(parts.map(({ printed }) => printed).join("")),
        );
        const types =
          block?.type === "paragraph" ? inlineTypes(block.inlines) : [];
        for (const { inline } of parts) {
          if (inline !== undefined) {
            expect(types).toContain(inline);
          }
        }
      }),
      config(300),
    );
  });
});

/** Children of a picture in any order: an address, text, any known element, unknown ones. */
const pictureChild = fc.oneof(
  fc.constant((name: string) => `<src>/${name}.png</src>`),
  fc.constant((name: string) => name),
  fc
    .constantFrom(...Object.keys(RIS_ELEMENTS), "beschreibung", "src")
    .map((element) => (name: string) => `<${element}>${name}</${element}>`),
  fc.constant(
    (name: string) => `<src>/x.png<beschreibung>${name}</beschreibung></src>`,
  ),
  fc.constant(() => "\n  "),
);

/** What the page header and footer print is no part of a decision. */
const FURNITURE = new Set(["kzinhalt", "fzinhalt"]);

/** Every element that sets its text as a block, derived from the table. */
const BLOCKS = new Set(
  Object.entries(RIS_ELEMENTS).flatMap(([name, { type }]) =>
    type === "container" || type === "heading" || type === "paragraph"
      ? [name]
      : [],
  ),
);

describe("RIS pictures", () => {
  test("nothing a picture holds goes missing without a finding", async () => {
    await assertProperty(
      "nothing a picture holds goes missing without a finding",
      fc.property(fc.array(pictureChild, { maxLength: 6 }), (children) => {
        const parts = children.map((print, index) => print(`wort${index}x`));
        const parsed = parseRisDecisionXml({
          sourceDocumentId: "doc",
          caseNumber: "1",
          ecli: undefined,
          court: "court",
          decisionDate: undefined,
          decisionType: undefined,
          sourceUrl: undefined,
          xml: `<risdok><nutzdaten><abschnitt><absatz ct="text">vor <binary>${parts.join("")}</binary> nach</absatz></abschnitt></nutzdaten></risdok>`,
        }).unwrap();
        // One entry for each marker in the text, and the picture has one.
        const markers =
          parsed.fulltext.split(IMAGE_PLACEHOLDER.text).length - 1;
        expect(markers).toBeGreaterThan(0);
        expect(parsed.embeddedFiles).toHaveLength(markers);
        const address = parsed.embeddedFiles.at(0)?.src ?? "";
        for (const [index, part] of parts.entries()) {
          const name = `wort${index}x`;
          const element = /^<(?<element>[a-z]+)>/u.exec(part)?.groups?.[
            "element"
          ];
          if (
            !part.includes(name) ||
            address.includes(name) ||
            FURNITURE.has(element ?? "")
          ) {
            continue;
          }
          expect(
            parsed.fulltext.includes(name) || parsed.textFidelity !== undefined,
          ).toBe(true);
          if (part.includes("<beschreibung>")) {
            expect(parsed.unknownElements).toContain("beschreibung");
          }
          if (BLOCKS.has(element ?? "")) {
            expect(` ${parsed.fulltext} `).toMatch(
              new RegExp(`\\s${name}\\s`, "u"),
            );
          }
        }
      }),
      config(300),
    );
  });
});

/** A text leaf, or a line break where the text is `undefined`. */
const layoutLeaf = fc
  .constantFrom("Recht", " ", "  ", "Zeit ", " Antrag", undefined)
  .map((text): Inline =>
    text === undefined ? { type: "line-break" } : { type: "text", text },
  );

/** A leaf, or a mark around any number of `inner` inlines. */
const layoutLevel = (inner: fc.Arbitrary<Inline>): fc.Arbitrary<Inline> =>
  fc.oneof(
    layoutLeaf,
    fc
      .tuple(
        fc.constantFrom("bold", "italic", "underline"),
        fc.array(inner, { maxLength: 4 }),
      )
      .map(([type, children]): Inline => ({ type, children })),
  );

/** Text and line breaks under up to three levels of marks. */
const layoutInline = layoutLevel(layoutLevel(layoutLevel(layoutLeaf)));

/** The leaves of an inline tree in reading order. */
const leavesOf = (inlines: readonly Inline[]): Inline[] =>
  inlines.flatMap((inline) =>
    "children" in inline ? leavesOf(inline.children) : [inline],
  );

describe("RIS inline layout", () => {
  test("no line break leads, trails or repeats, whatever wraps it", async () => {
    await assertProperty(
      "no line break leads, trails or repeats, whatever wraps it",
      fc.property(fc.array(layoutInline, { maxLength: 8 }), (inlines) => {
        const leaves = leavesOf(normalizeInlineLayout(inlines));
        const breaks = leaves.flatMap((leaf, index) =>
          leaf.type === "line-break" ? [index] : [],
        );
        for (const index of breaks) {
          expect(index).toBeGreaterThan(0);
          expect(index).toBeLessThan(leaves.length - 1);
          expect(leaves.at(index + 1)?.type).not.toBe("line-break");
        }
        const text = (nodes: readonly Inline[]) =>
          nonSpace(
            nodes
              .map((leaf) => (leaf.type === "text" ? leaf.text : ""))
              .join(""),
          );
        expect(text(leaves)).toBe(text(leavesOf(inlines)));
      }),
      config(300),
    );
  });
});

const BLOCK_BODIES = [
  '<absatz ct="text">eins</absatz>',
  '<absatz ct="norm">ABGB §1</absatz>',
  "<abstand />",
  "<ueberschrift>Titel</ueberschrift>",
  '<absatz ct="begruendung">zwei <b>drei</b></absatz>',
] as const;

const readItems = (body: string) => {
  const $ = load(`<risdok><nutzdaten>${body}</nutzdaten></risdok>`, {
    xml: true,
  });
  const content = $("nutzdaten").first().get(0);
  if (content === undefined) {
    throw new Error("markup has no nutzdaten");
  }
  return readRisContent(content);
};

describe("RIS unknown wrappers", () => {
  test("paragraphs inside unknown wrappers read as they would unwrapped", async () => {
    await assertProperty(
      "paragraphs inside unknown wrappers read as they would unwrapped",
      fc.property(
        fc.array(fc.constantFrom(...BLOCK_BODIES), {
          minLength: 1,
          maxLength: 6,
        }),
        fc.array(fc.constantFrom("neu", "zusatz", "rahmen"), {
          minLength: 1,
          maxLength: 3,
        }),
        (blocks, wrappers) => {
          const body = blocks.join("");
          const wrapped = `${wrappers.map((name) => `<${name}>`).join("")}${body}${wrappers
            .toReversed()
            .map((name) => `</${name}>`)
            .join("")}`;
          const reading = readItems(wrapped);
          expect(reading.items).toEqual(readItems(body).items);
          expect(reading.unknownElements).toEqual([...new Set(wrappers)]);
        },
      ),
      config(200),
    );
  });
});
