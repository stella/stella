import { describe, expect, test } from "bun:test";

import {
  ADVOCATE_GENERAL_ABBREVIATION,
  ADVOCATE_GENERAL_TITLE,
  DECISION_KIND_WORDS,
  decisionKindOfWord,
} from "./decision-kind-words";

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

  test("a word names one kind in every language that lists it", () => {
    const kindsOfWord = new Map<string, Set<string>>();
    for (const words of Object.values(DECISION_KIND_WORDS)) {
      for (const [word, kind] of Object.entries(words)) {
        kindsOfWord.set(word, (kindsOfWord.get(word) ?? new Set()).add(kind));
      }
    }
    expect(
      [...kindsOfWord].filter(([, kinds]) => kinds.size > 1).map(([w]) => w),
    ).toEqual([]);
  });

  test("an Advocate General's title is read in each language, AG only as printed", () => {
    const titled = (text: string) =>
      [...text.matchAll(ADVOCATE_GENERAL_TITLE)].length > 0 ||
      ADVOCATE_GENERAL_ABBREVIATION.test(text);
    for (const text of [
      "conclusions de l'avocat general",
      "See AG Szpunar",
      "Cf. AG Kokott",
      "per AG M. Szpunar",
      "see AG O'Leary",
      "see AG KOKOTT",
      "Opinion of Advocate General Kokott",
      "the Advocate-General",
      "stanovisko generálního advokáta",
      "opinia rzecznika generalnego",
      "conclusions de l'avocat général",
      "Schlussanträge des Generalanwalts",
      "conclusioni dell'avvocato generale",
      "conclusões do advogado-geral",
      "conclusiones del abogado general",
      "the opinion of AG Kokott",
      "see AG Szpunar",
    ]) {
      expect(titled(text), text).toBe(true);
    }
    for (const text of [
      "the ag sector",
      "a general advocate of reform",
      "Daimler AG",
      "of Siemens AG",
      "des AG Berlin",
    ]) {
      expect(titled(text), text).toBe(false);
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
