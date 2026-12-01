import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { respell } from "./spelling";
import cases from "./spelling.fixtures.json";

// The desktop's local spelling pass (dictation_spelling.rs) reads the same
// cases, so both spell the same words the same way.
describe("respell", () => {
  test("the shared cases are there", () => {
    expect(cases.length).toBeGreaterThan(0);
  });

  for (const { name, text, words, expected } of cases) {
    test(name, () => {
      expect(respell(text, words)).toBe(expected);
    });
  }
});

/** Custom words with misheard forms that meet in the texts below: a form of
 *  one word close to another word, a form that is a phrase, a word that
 *  ends in a full stop, one with digits. */
const WORDS = [
  { word: "Dvořák", misheard: ["vorzak", "dvorschak"] },
  { word: "Dvořáček", misheard: ["vorzacek"] },
  { word: "Hájek Brož", misheard: ["hajik bros"] },
  { word: "Whitcombe", misheard: ["witcom"] },
  { word: "s. r. o.", misheard: ["esero"] },
  { word: "ISO 27001", misheard: ["iso 27 001"] },
  { word: "e-mailem", misheard: ["imejlem"] },
  { word: "Kubernetes", misheard: ["cooper nettis"] },
  "Hrdlička",
  { word: "Novák", misheard: ["novacek"] },
  "Nováček",
] as const satisfies Parameters<typeof respell>[1];

/** Forms, their endings and near misses, the words themselves and
 *  ordinary words. */
const HEARD = [
  "vorzak",
  "Vorzakem",
  "vorzakovi",
  "dvorschak",
  "vorzacka",
  "hajik",
  "bros",
  "hajik bros",
  "witcom's",
  "esero",
  "iso",
  "27",
  "001",
  "002",
  "imejlem",
  "cooper",
  "nettis",
  "novacek",
  "novacka",
  "novak",
  "Dvořák",
  "dvorak",
  "hrdlicka",
  "Whitcombe",
] as const;

const ORDINARY = ["pan", "a", "smlouva", "volal", "zítra", "Praha"] as const;

const textOf = (words: readonly string[]) =>
  fc
    .array(
      fc.tuple(
        fc.constantFrom(...words),
        fc.constantFrom(" ", ", ", ". ", " "),
      ),
      { minLength: 1, maxLength: 6 },
    )
    .map((parts) =>
      parts
        .map(([word, after]) => `${word}${after}`)
        .join("")
        .trimEnd(),
    );

describe("misheard forms", () => {
  test("writing misheard forms as their words is idempotent", () => {
    assertProperty(
      "writing misheard forms as their words is idempotent",
      fc.property(textOf([...HEARD, ...ORDINARY]), (text) => {
        const once = respell(text, WORDS);
        expect(respell(once, WORDS)).toBe(once);
      }),
    );
  });

  test("text without a misheard form or a near miss stays as it is", () => {
    assertProperty(
      "text without a misheard form or a near miss stays as it is",
      fc.property(textOf(ORDINARY), (text) => {
        expect(respell(text, WORDS)).toBe(text);
      }),
    );
  });
});
