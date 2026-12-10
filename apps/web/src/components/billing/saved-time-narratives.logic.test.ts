import { describe, expect, test } from "bun:test";

import {
  narrativeOneLine,
  SAVED_NARRATIVE_NAME_MAX_LENGTH,
  SUGGESTED_NARRATIVE_NAME_MAX_GRAPHEMES,
  suggestNarrativeName,
} from "./saved-time-narratives.logic";

const graphemeCount = (text: string) =>
  [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)]
    .length;

describe("suggestNarrativeName", () => {
  test("suggests nothing for an empty or blank narrative", () => {
    expect(suggestNarrativeName("")).toBe("");
    expect(suggestNarrativeName("  \n\t \r\n ")).toBe("");
  });

  test("keeps a short first line as it is, trimmed", () => {
    expect(suggestNarrativeName("  Review of the lease  ")).toBe(
      "Review of the lease",
    );
  });

  test("takes the first non-blank line of a multi-line narrative", () => {
    expect(
      suggestNarrativeName("\n  \r\nCall with client\r\nAgreed next steps"),
    ).toBe("Call with client");
    expect(suggestNarrativeName("Draft\tmotion   to dismiss\nsecond")).toBe(
      "Draft motion to dismiss",
    );
  });

  test("cuts a long line at the last word inside the cap", () => {
    const narrative =
      "Preparation of the statement of claim, review of the evidence and correspondence with opposing counsel";
    const name = suggestNarrativeName(narrative);
    expect(name).toBe("Preparation of the statement of claim, review of the");
    expect(graphemeCount(name)).toBeLessThanOrEqual(
      SUGGESTED_NARRATIVE_NAME_MAX_GRAPHEMES,
    );
    expect(narrative.startsWith(name)).toBe(true);
  });

  test("keeps the whole last word when the cap lands right before a space", () => {
    const head = `${"abcd ".repeat(11)}abcde`;
    expect(graphemeCount(head)).toBe(SUGGESTED_NARRATIVE_NAME_MAX_GRAPHEMES);
    expect(suggestNarrativeName(`${head} tail of the narrative`)).toBe(head);
  });

  test("drops the space when the cap lands right after one", () => {
    const narrative = "abcd ".repeat(20);
    const name = suggestNarrativeName(narrative);
    expect(name).toBe("abcd ".repeat(12).trimEnd());
    expect(graphemeCount(name)).toBe(59);
  });

  test("drops clause punctuation left at the end of a word cut", () => {
    const narrative = `${"a".repeat(50)}, ${"b".repeat(20)}`;
    expect(suggestNarrativeName(narrative)).toBe("a".repeat(50));
  });

  test("hard-cuts a line with no space inside the cap", () => {
    const narrative = "x".repeat(200);
    expect(suggestNarrativeName(narrative)).toBe(
      "x".repeat(SUGGESTED_NARRATIVE_NAME_MAX_GRAPHEMES),
    );
  });

  test("never splits an emoji or a combining sequence", () => {
    const family = "\u{1F468}‍\u{1F469}‍\u{1F467}";
    const flag = "\u{1F1E8}\u{1F1FF}";
    const accented = "é";
    const narrative = `${family}${flag}${accented}`.repeat(30);
    const name = suggestNarrativeName(narrative);
    // 14 code units a repeat: the API's limit is reached before the
    // grapheme cap, and the cut still falls between whole graphemes.
    expect(`${family}${flag}${accented}`.length).toBe(14);
    expect(name).toBe(`${family}${flag}${accented}`.repeat(9));
    expect(name.length).toBeLessThanOrEqual(SAVED_NARRATIVE_NAME_MAX_LENGTH);
    expect(name.isWellFormed()).toBe(true);
  });

  test("cuts right-to-left text on a word boundary and keeps it well formed", () => {
    const narrative =
      "مراجعة عقد الإيجار مع العميل وإعداد مذكرة قانونية مفصلة حول الالتزامات والحقوق";
    const name = suggestNarrativeName(narrative);
    expect(graphemeCount(name)).toBeLessThanOrEqual(
      SUGGESTED_NARRATIVE_NAME_MAX_GRAPHEMES,
    );
    expect(narrative.startsWith(name)).toBe(true);
    expect(narrative.charAt(name.length)).toBe(" ");
    expect(name.isWellFormed()).toBe(true);
  });

  test("stays within the API's code-unit limit for wide graphemes", () => {
    // Each grapheme is 11 UTF-16 code units, so 60 of them would be 660.
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}";
    expect(family.length).toBe(11);
    const name = suggestNarrativeName(family.repeat(80));
    expect(name.length).toBeLessThanOrEqual(SAVED_NARRATIVE_NAME_MAX_LENGTH);
    expect(name).toBe(family.repeat(11));
    expect(name.isWellFormed()).toBe(true);
  });

  test("cuts a short line of wide graphemes to the code-unit limit on a word", () => {
    // Three graphemes of six code units each: few graphemes, many code units.
    const word = "a\u0301\u0302\u0303\u0304\u0305".repeat(3);
    const narrative = Array.from({ length: 10 }, () => word).join(" ");
    expect(graphemeCount(narrative)).toBe(39);
    expect(narrative.length).toBe(189);
    const name = suggestNarrativeName(narrative);
    expect(name).toBe(Array.from({ length: 6 }, () => word).join(" "));
    expect(name.length).toBeLessThanOrEqual(SAVED_NARRATIVE_NAME_MAX_LENGTH);
  });

  test("a single grapheme longer than the limit still yields a well-formed name", () => {
    const narrative = `a${"\u0301".repeat(300)}`;
    const name = suggestNarrativeName(narrative);
    expect(name.length).toBe(SAVED_NARRATIVE_NAME_MAX_LENGTH);
    expect(name.isWellFormed()).toBe(true);
  });

  test("never suggests a blank name for a line of separators", () => {
    const dashes = "-".repeat(80);
    expect(suggestNarrativeName(`${dashes}\nBody`)).toBe(
      "-".repeat(SUGGESTED_NARRATIVE_NAME_MAX_GRAPHEMES),
    );
    const mixed = "-- ".repeat(40);
    const name = suggestNarrativeName(mixed);
    expect(name.trim().length).toBeGreaterThan(0);
    expect(mixed.startsWith(name)).toBe(true);
    expect(suggestNarrativeName("---")).toBe("---");
  });
});

describe("narrativeOneLine", () => {
  test("folds line breaks and whitespace runs into single spaces", () => {
    expect(narrativeOneLine("  First line\n\nsecond\tline  ")).toBe(
      "First line second line",
    );
  });
});
