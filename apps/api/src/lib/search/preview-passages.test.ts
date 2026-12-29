import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { normalizeUnicode } from "@stll/text-normalize";

import {
  buildSearchPreviewPassages,
  cutStoredTextPassages,
  SEARCH_PREVIEW_PASSAGE_OVERLAP,
  SEARCH_PREVIEW_SOURCE_CHARACTER_LIMIT,
  STORED_TEXT_PASSAGE_CHARACTERS,
  STORED_TEXT_PASSAGE_LIMIT,
} from "@/api/lib/search/preview-passages";

const codePoints = (text: string): string[] => Array.from(text);

describe("search preview passages", () => {
  test("every accepted query-sized source span is contained in a passage", () => {
    const body = `${"a".repeat(49_300)}${"🧑🏽‍⚖️".repeat(300)}${"b".repeat(50_000)}`;
    const bodyPoints = codePoints(body);
    const passages = buildSearchPreviewPassages("Title", body);

    for (const passage of passages) {
      expect(codePoints(passage.content).length).toBeLessThanOrEqual(
        SEARCH_PREVIEW_SOURCE_CHARACTER_LIMIT,
      );
    }

    for (let start = 0; start < bodyPoints.length; start += 97) {
      const span = bodyPoints
        .slice(start, start + SEARCH_PREVIEW_PASSAGE_OVERLAP)
        .join("");
      expect(passages.some(({ content }) => content.includes(span))).toBe(true);
    }
  });

  test("is deterministic and always emits ordinal zero", () => {
    const first = buildSearchPreviewPassages("Matter", "");
    expect(first).toEqual([{ content: "Matter ", ordinal: 0 }]);
    expect(buildSearchPreviewPassages("Matter", "")).toEqual(first);
  });

  test("repeats the title so title-only matches select ordinal zero", () => {
    const passages = buildSearchPreviewPassages(
      "Unique title",
      "body ".repeat(30_000),
    );

    expect(passages.length).toBeGreaterThan(1);
    for (const [ordinal, passage] of passages.entries()) {
      expect(passage.ordinal).toBe(ordinal);
      expect(passage.content.startsWith("Unique title ")).toBe(true);
    }
  });

  test("locates a passage around one million characters", () => {
    const marker = "persisted-locator-regression";
    const body = `${"x".repeat(1_000_000)} ${marker} tail`;
    const passages = buildSearchPreviewPassages("Decision", body);
    const match = passages.find(({ content }) => content.includes(marker));

    expect(match?.ordinal).toBeGreaterThan(0);
    expect(match?.content.length).toBeLessThanOrEqual(
      SEARCH_PREVIEW_SOURCE_CHARACTER_LIMIT,
    );
  });
});

describe("stored text passages", () => {
  const SENTENCE = "Soud posoudil věc 🧑🏽‍⚖️ podle spisu.";
  const texts = {
    sentences: `${SENTENCE} `.repeat(6000),
    paragraphs: `${SENTENCE.repeat(9)}\n`.repeat(600),
    "no spaces": "ab🧑🏽‍⚖️".repeat(20_000),
    empty: "",
    short: SENTENCE,
  } as const;

  test.each(Object.entries(texts))(
    "hold every query-sized span: %s",
    (_name, text) => {
      const { coverage, passages } = cutStoredTextPassages({
        title: "Title",
        text,
      });
      expect(coverage).toBe("whole");
      for (const { content } of passages) {
        expect(content.startsWith("Title ")).toBe(true);
        expect(content.length).toBeLessThanOrEqual(
          STORED_TEXT_PASSAGE_CHARACTERS,
        );
        expect(content.isWellFormed()).toBe(true);
      }
      for (let start = 0; start < text.length; start += 97) {
        const span = text.slice(start, start + SEARCH_PREVIEW_PASSAGE_OVERLAP);
        expect(passages.some(({ content }) => content.includes(span))).toBe(
          true,
        );
      }
    },
  );

  test("begin and end with whole sentences where the text has them", () => {
    const { passages } = cutStoredTextPassages({
      title: "",
      text: texts.sentences,
    });
    for (const { content } of passages.slice(0, -1)) {
      expect(content.endsWith(". ")).toBe(true);
    }
  });

  test("stop at their limit and say so", () => {
    const text = "slovo ".repeat(100_000);
    const { coverage, passages } = cutStoredTextPassages({ title: "", text });
    expect(coverage).toBe("beginning");
    expect(passages).toHaveLength(STORED_TEXT_PASSAGE_LIMIT);
  });

  test("open with a title cut between characters", () => {
    const { passages } = cutStoredTextPassages({
      title: `${"a".repeat(999)}𝐀b`,
      text: "Text.",
    });
    expect(passages.at(0)?.content).toBe(`${"a".repeat(999)} Text.`);
  });

  test("open with the one around the search's excerpt", () => {
    const text = `${"slovo ".repeat(100_000)}předkupní (právo)  k věci${" slovo".repeat(9)}`;
    const { passages } = cutStoredTextPassages({
      title: "",
      text,
      excerpt: "krátké ... předkupní (právo) k věci",
    });
    expect(passages.at(0)?.content).toContain("předkupní (právo)");
    expect(passages.slice(1).map(({ content }) => content)).toEqual(
      cutStoredTextPassages({ title: "", text }).passages.map(
        ({ content }) => content,
      ),
    );
  });

  test.each([
    ["a no-break space", "\u00A0"],
    ["a tab", "\t"],
  ])("break between words separated by %s", (_name, space) => {
    const text = `slovo${space}`.repeat(20_000);
    const { passages } = cutStoredTextPassages({ title: "", text });
    for (const { content } of passages) {
      expect(
        content
          .trim()
          .split(/\s+/u)
          .every((word) => word === "slovo"),
      ).toBe(true);
    }
  });

  test.each([
    ["composed", "NFC", "NFD"],
    ["decomposed", "NFD", "NFC"],
  ] as const)(
    "find an excerpt in %s text, whichever way it spells its accents",
    (_name, stored, shown) => {
      const phrase = "náhrady škody";
      const text = normalizeUnicode(
        `${"slovo ".repeat(100_000)}${phrase} k věci`,
        stored,
      );
      const { passages } = cutStoredTextPassages({
        title: "",
        text,
        excerpt: normalizeUnicode(phrase, shown),
      });
      expect(passages.at(0)?.content).toContain(
        normalizeUnicode(phrase, stored),
      );
    },
  );

  test(
    "a preview excerpt never changes the passages searched after its own",
    async () => {
      const text = `${texts.sentences}[a-z]+ (x|y) $1 \\d${texts.paragraphs}`;
      const plain = cutStoredTextPassages({ title: "Title", text });
      const excerpts = fc.oneof(
        fc.string({ unit: "binary", maxLength: 500 }),
        fc
          .tuple(fc.nat(text.length), fc.nat(500))
          .map(([start, length]) => text.slice(start, start + length)),
        fc.constantFrom("", " ", "…", ".*", "(", "[a-z]+ (x|y) $1 \\d"),
      );
      await assertProperty(
        "a preview excerpt never changes the passages searched after its own",
        fc.property(excerpts, (excerpt) => {
          const { coverage, passages } = cutStoredTextPassages({
            title: "Title",
            text,
            excerpt,
          });
          const contents = passages.map(({ content }) => content);
          const added = contents.slice(0, -plain.passages.length);
          expect(coverage).toBe(plain.coverage);
          expect(contents.slice(added.length)).toEqual(
            plain.passages.map(({ content }) => content),
          );
          expect(added.length).toBeLessThanOrEqual(1);
          expect(added.every((content) => text.includes(content))).toBe(true);
        }),
      );
    },
    propertyTestTimeout(30_000),
  );
});
