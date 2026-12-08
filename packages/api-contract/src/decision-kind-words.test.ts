import { describe, expect, test } from "bun:test";

import { DECISION_KIND_WORDS, decisionKindOfWord } from "./decision-kind-words";

describe("decision kind words", () => {
  test("a word names its kind in a language that lists it, in any case", () => {
    expect(decisionKindOfWord("postanowieniem", ["pl"])).toBe("order");
    expect(decisionKindOfWord("Wyrokiem", ["pl"])).toBe("judgment");
    expect(decisionKindOfWord("DECYZJI", ["pl"])).toBe(
      "administrative_decision",
    );
    expect(decisionKindOfWord("uchwałą", ["pl"])).toBe("resolution");
    expect(decisionKindOfWord("nálezem", ["cs"])).toBe("finding");
    expect(decisionKindOfWord("határozatában", ["hu"])).toBe("decision");
  });

  test("a word is read only in the languages asked for", () => {
    expect(decisionKindOfWord("postanowieniem", ["cs", "sk", "hu"])).toBeNull();
    expect(decisionKindOfWord("uznesením", ["cs"])).toBeNull();
    expect(decisionKindOfWord("uznesením", ["cs", "sk"])).toBe("order");
    expect(decisionKindOfWord("nález", [])).toBeNull();
  });

  test("an object's own members are not words", () => {
    for (const word of ["constructor", "toString", "__proto__", "valueOf"]) {
      expect(decisionKindOfWord(word, ["cs", "sk", "hu", "pl"])).toBeNull();
    }
  });

  test("every listed form is lowercase and a single word", () => {
    for (const words of Object.values(DECISION_KIND_WORDS)) {
      for (const word of Object.keys(words)) {
        expect(word).toBe(word.toLowerCase());
        expect(word).toMatch(/^\p{L}+$/u);
      }
    }
  });
});
