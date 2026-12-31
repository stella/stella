import { describe, expect, test } from "bun:test";

import { collapseSpacedLetters, letterSpacingJoins } from "./letter-spacing.js";

// Real letter-spaced court headings collapse; short single-letter word
// lists (Czech/Slovak prepositions) must stay untouched.
const GOLDEN: readonly (readonly [string, string])[] = [
  ["r o z h o d o l :", "rozhodol:"],
  ["z a m i e t a", "zamieta"],
  ["o d ô v o d n e n i e :", "odôvodnenie:"],
  ["súd r o z h o d o l : takto", "súd rozhodol: takto"],
  // Threshold floor: fewer than four spaced letters is left verbatim.
  ["a b", "a b"],
  ["a b c", "a b c"],
  ["u a v", "u a v"],
  // Four is the first run that collapses.
  ["a b c d", "abcd"],
  // Normal prose is never touched.
  ["hello world", "hello world"],
];

describe("collapseSpacedLetters", () => {
  test.each(GOLDEN)("collapse(%p) === %p", (input, expected) => {
    expect(collapseSpacedLetters(input)).toBe(expected);
  });

  test("collapses only runs of four or more spaced letters", () => {
    // Exhaustive check of the threshold: build an n-letter spaced run and
    // confirm it collapses iff n >= 4.
    const letters = "abcdefgh";
    for (let n = 1; n <= letters.length; n++) {
      const run = letters.slice(0, n).split("").join(" ");
      const collapsed = collapseSpacedLetters(run);
      if (n >= 4) {
        expect(collapsed).toBe(letters.slice(0, n));
      } else {
        expect(collapsed).toBe(run);
      }
    }
  });

  test("is idempotent", () => {
    for (const [input] of GOLDEN) {
      const once = collapseSpacedLetters(input);
      expect(collapseSpacedLetters(once)).toBe(once);
    }
  });
});

describe("letterSpacingJoins", () => {
  test("names the gaps the fold removes, and only those", () => {
    const text = "súd r o z h o d o l : a b c dnes";
    const joins = letterSpacingJoins(text);
    // The spaced word's gaps, its spaced colon's included; the gaps of
    // "a b c" and every word gap stay.
    expect(joins).toEqual([5, 7, 9, 11, 13, 15, 17, 19]);
    const drawn = text
      .split("")
      .filter((_, index) => !joins.includes(index))
      .join("");
    expect(drawn).toBe(collapseSpacedLetters(text));
  });

  test("names nothing in text without spaced letters", () => {
    expect(letterSpacingJoins("hello   world")).toEqual([]);
  });
});

test.each([
  "Zobacz lit. a, c i e w związku.",
  "Por. lit. b i d w zw. z ustępem.",
  "Por. lit. a i f w zw. z ustępem.",
  "Por. lit. a i f i art. 8.",
  "Wynik z X i Y umowy.",
  "Opis Danych X i Y i pozostawiania kopii.",
  "Plan przez X i Y w zakresie prac.",
  "Plan przez X i Y z Podmiotem.",
  "Zmiany w X i w Y, przy odbiorze.",
  "Test w X i Y programu.",
  "Wzór RPN = R x Z x W.",
  "Podział zysków z E i D do wypłaty.",
  "Działa z polecenia R M i w ramach umowy.",
  "Wskazano osoby A B C D.",
  "A B C D",
  "A a B s",
  "č í m s p á ch a l",
  "e lj á r á s t m e gs z ü n t e t i.",
  "H A T Á R O ZA T",
  "Z a t o s a o d s u d z u j e :",
  "j e p o v i n n ý",
  "s a z a s t a v u j e.",
  "s ú v i n n í,",
  "b o l o p r í p u s t n é.",
  "p o d m i e n e č n e o d k l a d á.",
  "R M i w",
  "z E i D",
  "X i Y z",
  "w X i w Y,",
  "R x Z x W.",
  "b i d w",
  "a i f i",
  "P l a n C o s t s",
  "Návrh se z a m í t á a dále platí.",
  "z a n e p l a t n é",
  "D E C I S Ã O A parte",
  "s e",
  "n i e",
  "j e",
  "s ú",
])("keeps ambiguous spacing in %p", (printed) => {
  expect(collapseSpacedLetters(printed)).toBe(printed);
  expect(letterSpacingJoins(printed)).toEqual([]);
});

test.each([
  "sprawa",
  "práva",
  "veci",
  "zasada",
  "DESPACHO",
  "DECISÃO",
  "Entscheidungsgründe",
])("reads the entire heading %p", (word) => {
  expect(collapseSpacedLetters(Array.from(word).join(" "))).toBe(word);
});

test.each(["se", "nie", "je", "sú"])(
  "reads %p beside spaced emphasis",
  (word) => {
    expect(
      collapseSpacedLetters(`Text ${Array.from(word).join(" ")}   v r a c í .`),
    ).toBe(`Text ${word} vrací.`);
  },
);

test.each([
  "ítéli",
  "rozhodol",
  "odôvodnenie",
  "zastavuje",
  "nepriznáva",
  "povinný",
  "zamieta",
  "nemá",
  "teda",
  "priznáva",
])("reads the complete operative word %p between ordinary words", (word) => {
  expect(
    collapseSpacedLetters(`Text ${Array.from(word).join(" ")} ďalej.`),
  ).toBe(`Text ${word} ďalej.`);
});

test("the ruling vocabulary does not override a lost word gap", () => {
  expect(collapseSpacedLetters("Uvádza, ž e m o ž n o podať návrh.")).toBe(
    "Uvádza, ž e m o ž n o podať návrh.",
  );
  expect(collapseSpacedLetters("Uvádza, ž e je to tak.")).toBe(
    "Uvádza, že je to tak.",
  );
  expect(collapseSpacedLetters("Návrh m o ž n o podať.")).toBe(
    "Návrh možno podať.",
  );
});

test("an opening quote leaves no detached initial on a recognized ruling word", () => {
  expect(collapseSpacedLetters("„P o z a s t a v u j e  účinnosť")).toBe(
    "„Pozastavuje účinnosť",
  );
});
