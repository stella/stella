import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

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
  { word: "Plzňák", misheard: ["lznrak", "plznschak"] },
  { word: "Plzňáček", misheard: ["lznracek"] },
  { word: "Zámek Groš", misheard: ["zamik groz"] },
  { word: "Wholesale", misheard: ["holsal"] },
  { word: "s. r. o.", misheard: ["esero"] },
  { word: "ISO 27001", misheard: ["iso 27 001"] },
  { word: "e-mailem", misheard: ["imejlem"] },
  { word: "Kubernetes", misheard: ["cooper nettis"] },
  "Trubička",
  { word: "Prvák", misheard: ["prvacek"] },
  "Prváček",
] as const satisfies Parameters<typeof respell>[1];

/** Forms, their endings and near misses, the words themselves and
 *  ordinary words. */
const HEARD = [
  "lznrak",
  "Lznrakem",
  "lznrakovi",
  "plznschak",
  "lznracka",
  "zamik",
  "groz",
  "zamik groz",
  "holsal's",
  "esero",
  "iso",
  "27",
  "001",
  "002",
  "imejlem",
  "cooper",
  "nettis",
  "prvacek",
  "prvacka",
  "prvak",
  "Plzňák",
  "plznak",
  "trubicka",
  "Wholesale",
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
  test("writing misheard forms as their words is idempotent", async () => {
    await assertProperty(
      "writing misheard forms as their words is idempotent",
      fc.property(textOf([...HEARD, ...ORDINARY]), (text) => {
        const once = respell(text, WORDS);
        expect(respell(once, WORDS)).toBe(once);
      }),
    );
  });

  test("text without a misheard form or a near miss stays as it is", async () => {
    await assertProperty(
      "text without a misheard form or a near miss stays as it is",
      fc.property(textOf(ORDINARY), (text) => {
        expect(respell(text, WORDS)).toBe(text);
      }),
    );
  });
});
