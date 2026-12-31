import { describe, expect, it } from "bun:test";

import { foldSearchMatchText, normalizeUnicode } from "@stll/text-normalize";

import { buildSearchResults, type SearchPiece } from "./reader-search";

/**
 * A decision's own spelling against what a reader types into the find bar,
 * with the words a list filter finds the same way. Each row's shown word folds
 * to a different length or shape, so the mark has to be mapped back.
 */
const FIND_CASES = [
  {
    language: "cs",
    text: "Rozsudek Dvořákové.",
    typed: "dvorakove",
    marked: ["Dvořákové"],
  },
  {
    language: "de",
    text: "Die Straße ist gesperrt.",
    typed: "strasse",
    marked: ["Straße"],
  },
  {
    language: "de",
    text: "Herr MÜLLER klagt.",
    typed: "muller",
    marked: ["MÜLLER"],
  },
  {
    language: "fr",
    text: "L'œuvre ﬁnale d'Élise.",
    typed: "oeuvre finale elise",
    marked: ["œuvre", "ﬁnale", "Élise"],
  },
  {
    language: "ar",
    text: "قال مُحَمَّد إن أحمد",
    typed: "محمد احمد",
    marked: ["مُحَمَّد", "أحمد"],
  },
  {
    language: "tr",
    text: "İSTANBUL ve Istanbul",
    typed: "istanbul",
    marked: ["İSTANBUL", "Istanbul"],
  },
] as const;

describe("find in a decision, across languages", () => {
  for (const { language, marked, text, typed } of FIND_CASES) {
    it(`${language}: "${typed}" marks the decision's own spelling`, () => {
      // Each fixture must fold to something else, or the mapping is untested.
      for (const word of marked) {
        expect(foldSearchMatchText(word)).not.toBe(word);
      }
      const result = buildSearchResults({
        pieces: [{ id: "p1", spacing: "word-evidence", text }],
        query: typed,
      });

      expect(
        result.rangesByPieceId["p1"]?.map(({ end, start }) =>
          text.slice(start, end),
        ),
      ).toEqual([...marked]);
      expect(result.matchCount).toBe(marked.length);
    });
  }
});

describe("buildSearchResults", () => {
  it("matches case-insensitively and ignores diacritics", () => {
    const result = buildSearchResults({
      pieces: [
        { id: "p1", spacing: "word-evidence", text: "Ústavní soud rozhodl." },
      ],
      query: "ustavni",
    });

    expect(result.matchCount).toBe(1);
    expect(result.rangesByPieceId["p1"]).toEqual([
      { type: "search", start: 0, end: 7, matchIndex: 0 },
    ]);
  });

  // The corpus rarely repeats the reader's phrase verbatim, so a multi-word
  // query the text never uses whole is its words: each one marked where the
  // text uses it, apart and in the publisher's own spelling.
  it("marks every word of a phrase the text never uses", () => {
    const text = "Náhrada škody a jiné újmy.";
    const result = buildSearchResults({
      pieces: [{ id: "p1", spacing: "word-evidence", text }],
      query: "náhrada újmy",
    });

    expect(result.matchCount).toBe(2);
    expect(
      result.rangesByPieceId["p1"]?.map((range) =>
        text.slice(range.start, range.end),
      ),
    ).toEqual(["Náhrada", "újmy"]);
  });

  // A docket typed into the find bar is the citation the reader is after; the
  // same digits standing alone in an article number or a date are noise.
  it("marks only the phrase where the text uses it", () => {
    const pieces: SearchPiece[] = [
      {
        id: "p1",
        spacing: "word-evidence",
        text: "práva na ochranu (čl. 7 odst. 1 a čl. 10 Listiny).",
      },
      {
        id: "p2",
        spacing: "word-evidence",
        text: "nález ze dne 12. 10. 1994. Jak uzavřel v rozsudku č. j. 10 As 245/2016-41 Nejvyšší správní soud.",
      },
    ];
    const result = buildSearchResults({ pieces, query: "10 As 245/2016" });

    expect(result.matchCount).toBe(1);
    expect(result.rangesByPieceId["p1"]).toBeUndefined();
    const text = pieces[1]?.text ?? "";
    expect(
      result.rangesByPieceId["p2"]?.map((range) =>
        text.slice(range.start, range.end),
      ),
    ).toEqual(["10 As 245/2016"]);
  });

  it("does not run a phrase on from a longer number", () => {
    const text = "Rozsudek 100 As 245/2016 a rozsudek 10 As 245/2016.";
    const result = buildSearchResults({
      pieces: [{ id: "p1", spacing: "word-evidence", text }],
      query: "10 as 245/2016",
    });

    expect(
      result.rangesByPieceId["p1"]?.map((range) =>
        text.slice(range.start, range.end),
      ),
    ).toEqual(["10 As 245/2016"]);
  });

  // The last word is the one the reader may still be typing.
  it("lets the phrase's last word be a prefix", () => {
    const text = "Náhrada škody a náhrada škodné události.";
    const result = buildSearchResults({
      pieces: [{ id: "p1", spacing: "word-evidence", text }],
      query: "nahrada skod",
    });

    expect(
      result.rangesByPieceId["p1"]?.map((range) =>
        text.slice(range.start, range.end),
      ),
    ).toEqual(["Náhrada škody", "náhrada škodné"]);
  });

  it("does not join a phrase across pieces", () => {
    const result = buildSearchResults({
      pieces: [
        { id: "p1", spacing: "word-evidence", text: "Krajský soud 10" },
        { id: "p2", spacing: "word-evidence", text: "As rozhodl." },
      ],
      query: "10 As",
    });

    expect(result.matchCount).toBe(2);
  });

  // An inflected corpus writes the word the sentence needs, not the one the
  // reader typed; marking the prefix alone would leave a stray ending behind.
  it("marks the whole inflected word, not the prefix that matched", () => {
    const result = buildSearchResults({
      pieces: [
        {
          id: "p1",
          spacing: "word-evidence",
          text: "Rozsah odpovědnosti žalovaného.",
        },
      ],
      query: "odpovědnost",
    });

    expect(result.matchCount).toBe(1);
    const [range] = result.rangesByPieceId["p1"] ?? [];
    expect(
      "Rozsah odpovědnosti žalovaného.".slice(range?.start, range?.end),
    ).toBe("odpovědnosti");
  });

  it("does not mark the middle of an unrelated word", () => {
    expect("doprava").toContain("pra");

    const result = buildSearchResults({
      pieces: [
        { id: "p1", spacing: "word-evidence", text: "Doprava a pravidlo." },
      ],
      query: "pra",
    });

    expect(result.matchCount).toBe(1);
    expect(result.rangesByPieceId["p1"]).toEqual([
      { type: "search", start: 10, end: 18, matchIndex: 0 },
    ]);
  });

  it("treats punctuation and repeated whitespace as separators", () => {
    const result = buildSearchResults({
      pieces: [
        {
          id: "p1",
          spacing: "word-evidence",
          text: "§ 13, odst. 1  obč. zák.",
        },
      ],
      query: "odst obc zak",
    });

    expect(result.matchCount).toBe(3);
    expect(result.rangesByPieceId["p1"]).toEqual([
      { type: "search", start: 6, end: 10, matchIndex: 0 },
      { type: "search", start: 15, end: 18, matchIndex: 1 },
      { type: "search", start: 20, end: 23, matchIndex: 2 },
    ]);
  });

  it("counts matches across multiple pieces in render order", () => {
    const result = buildSearchResults({
      pieces: [
        { id: "p1", spacing: "word-evidence", text: "Smith v. Jones" },
        {
          id: "p2",
          spacing: "word-evidence",
          text: "Jones cited Smith again.",
        },
      ],
      query: "smith",
    });

    expect(result.matchCount).toBe(2);
    expect(result.rangesByPieceId).toEqual({
      p1: [{ type: "search", start: 0, end: 5, matchIndex: 0 }],
      p2: [{ type: "search", start: 12, end: 17, matchIndex: 1 }],
    });
  });

  it("groups repeated piece IDs without moving their first encounter order", () => {
    const result = buildSearchResults({
      pieces: [
        { id: "p1", spacing: "word-evidence", text: "Smith" },
        { id: "p2", spacing: "word-evidence", text: "Smith" },
        { id: "p1", spacing: "word-evidence", text: "Smith" },
      ],
      query: "smith",
    });

    expect(result.matchCount).toBe(3);
    expect(Object.keys(result.rangesByPieceId)).toEqual(["p1", "p2"]);
    expect(
      result.rangesByPieceId["p1"]?.map(({ matchIndex }) => matchIndex),
    ).toEqual([0, 2]);
    expect(
      result.rangesByPieceId["p2"]?.map(({ matchIndex }) => matchIndex),
    ).toEqual([1]);
  });

  it("finds a provision by its one-digit number", () => {
    const result = buildSearchResults({
      pieces: [
        { id: "p1", spacing: "word-evidence", text: "ČÁST PRVNÍ" },
        { id: "p2", spacing: "word-evidence", text: "§ 1" },
        {
          id: "p3",
          spacing: "word-evidence",
          text: "(2) Podle odstavce 1 písm. a)",
        },
      ],
      query: "§ 1",
    });

    expect(result.matchCount).toBe(2);
    expect(result.rangesByPieceId).toEqual({
      p2: [{ type: "search", start: 2, end: 3, matchIndex: 0 }],
      p3: [{ type: "search", start: 19, end: 20, matchIndex: 1 }],
    });
  });

  it("finds the short words a reader types", () => {
    const text = "Za to je odpovědný, a to platí za vše.";
    const phrase = buildSearchResults({
      pieces: [{ id: "p1", spacing: "word-evidence", text }],
      query: "za to",
    });
    const words = buildSearchResults({
      pieces: [{ id: "p1", spacing: "word-evidence", text }],
      query: "to za",
    });

    expect(
      phrase.rangesByPieceId["p1"]?.map(({ end, start }) =>
        text.slice(start, end),
      ),
    ).toEqual(["Za to"]);
    expect(
      words.rangesByPieceId["p1"]?.map(({ end, start }) =>
        text.slice(start, end),
      ),
    ).toEqual(["Za", "to", "to", "za"]);
  });

  it("handles contextual lowercasing such as Greek final sigma", () => {
    const result = buildSearchResults({
      pieces: [{ id: "p1", spacing: "word-evidence", text: "ΛΟΓΟΣ" }],
      query: "λόγος",
    });

    expect(result.matchCount).toBe(1);
    expect(result.rangesByPieceId["p1"]).toEqual([
      { type: "search", start: 0, end: 5, matchIndex: 0 },
    ]);
  });

  it("folds Arabic presentation forms copied from a PDF", () => {
    const result = buildSearchResults({
      pieces: [{ id: "p1", spacing: "word-evidence", text: "ﺍﺣﻤﺪ" }],
      query: "احمد",
    });

    expect(result.matchCount).toBe(1);
  });

  it("folds decomposed Arabic hamza marks copied from OCR", () => {
    // Alef followed by a combining hamza above, as OCR emits it.
    // Decomposed here rather than written as a literal: a formatter or an
    // editor may compose the literal back into one code point and leave the
    // decomposition this test is about untested. The length says it did not.
    const decomposed = normalizeUnicode("أحمد", "NFD");
    expect(decomposed).toHaveLength(5);

    const result = buildSearchResults({
      pieces: [{ id: "p1", spacing: "word-evidence", text: decomposed }],
      query: "احمد",
    });

    expect(result.matchCount).toBe(1);
    expect(result.rangesByPieceId["p1"]).toEqual([
      { type: "search", start: 0, end: 5, matchIndex: 0 },
    ]);
  });

  it("folds Arabic alef-hamza and teh-marbuta variants", () => {
    const result = buildSearchResults({
      pieces: [{ id: "p1", spacing: "word-evidence", text: "خدمة أحمد" }],
      query: "خدمه احمد",
    });

    // Both words fold to the typed spelling, so the phrase is found whole.
    expect(result.matchCount).toBe(1);
    expect(result.rangesByPieceId["p1"]).toEqual([
      { type: "search", start: 0, end: 9, matchIndex: 0 },
    ]);
  });

  it("ignores Arabic tatweel and folds Arabic-Indic digits", () => {
    const result = buildSearchResults({
      pieces: [{ id: "p1", spacing: "word-evidence", text: "رقم ٢٠٢٤" }],
      query: "2024",
    });

    expect(result.matchCount).toBe(1);
    expect(result.rangesByPieceId["p1"]).toEqual([
      { type: "search", start: 4, end: 8, matchIndex: 0 },
    ]);
  });

  // The word starts with an astral letter, so "abc" is inside it, not at a
  // word start: a unit-wise boundary check would mark the tail of the word.
  it("does not mark inside a word that opens with an astral letter", () => {
    const result = buildSearchResults({
      pieces: [{ id: "p1", spacing: "word-evidence", text: "\u{10348}abc" }],
      query: "abc",
    });

    expect(result.matchCount).toBe(0);
  });

  it("locates matches after astral-plane characters", () => {
    // U+10348 (Gothic letter hwair, "𐍈") is a non-BMP letter encoded as a
    // UTF-16 surrogate pair. Offsets are code-unit offsets, so the normalizer
    // and the offset maps must stay aligned with those units even when a
    // single code point consumes two of them in the source.
    const result = buildSearchResults({
      pieces: [{ id: "p1", spacing: "word-evidence", text: "𐍈 abc" }],
      query: "abc",
    });

    expect(result.matchCount).toBe(1);
    expect(result.rangesByPieceId["p1"]).toEqual([
      { type: "search", start: 3, end: 6, matchIndex: 0 },
    ]);
  });
});
