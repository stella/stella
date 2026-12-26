import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { joinDictation } from "./join";
import cases from "./join.fixtures.json";

// The desktop's continuation (dictation_join.rs) reads the same cases, so
// both join dictations the same way.
describe("joinDictation", () => {
  test("the shared cases are there", () => {
    expect(cases.length).toBeGreaterThan(0);
  });

  for (const { name, before, text, names, locale, expected } of cases) {
    test(name, () => {
      expect(
        joinDictation({
          before,
          text,
          names: names ?? [],
          locale: locale ?? "cs",
        }),
      ).toEqual(expected);
    });
  }
});

const word = fc.constantFrom(
  "smlouva",
  "Smlouva",
  "dílo",
  "Prvák",
  "NDA",
  "iPhone",
  "I'll",
  "čtvrtek",
  "zítra",
);
const mark = fc.constantFrom("", ".", ",", "?", "!", ";", ":", "…", "(", "„");
const gap = fc.constantFrom("", " ", "  ", "\n", " \n ");
const piece = fc.tuple(mark, word, mark, gap).map((parts) => parts.join(""));
const passage = fc
  .array(piece, { maxLength: 6 })
  .map((pieces) => pieces.join(""));
const locale = fc.constantFrom("cs", "en", "de", "sk");
const names = fc.constantFrom([], ["Prvák"], ["Smlouva"]);

const letters = (text: string): string =>
  Array.from(text.toLowerCase())
    .filter((character) => /\p{L}/u.test(character))
    .join("");

describe("properties", () => {
  test("no letter of the dictation is lost or added", async () => {
    await assertProperty(
      "no letter of the dictation is lost or added",
      fc.property(
        passage,
        passage,
        names,
        locale,
        (before, text, known, tag) => {
          const joined = joinDictation({
            before,
            text,
            names: known,
            locale: tag,
          });
          expect(letters(joined.text)).toBe(letters(text));
        },
      ),
    );
  });

  test("only spaces are taken back, and only the ones before the text", async () => {
    await assertProperty(
      "only spaces are taken back, and only the ones before the text",
      fc.property(
        passage,
        passage,
        names,
        locale,
        (before, text, known, tag) => {
          const { erase } = joinDictation({
            before,
            text,
            names: known,
            locale: tag,
          });
          expect(/^[ \t]*$/u.test(before.slice(before.length - erase))).toBe(
            true,
          );
        },
      ),
    );
  });

  test("joining what a join typed again changes nothing", async () => {
    await assertProperty(
      "joining what a join typed again changes nothing",
      fc.property(
        passage,
        passage,
        names,
        locale,
        (before, text, known, tag) => {
          const once = joinDictation({
            before,
            text,
            names: known,
            locale: tag,
          });
          const kept = before.slice(0, before.length - once.erase);
          expect(
            joinDictation({
              before: kept,
              text: once.text,
              names: known,
              locale: tag,
            }),
          ).toEqual({ erase: 0, text: once.text });
        },
      ),
    );
  });

  test("after a sentence's end the next word starts with a capital", async () => {
    const lowercase = fc.constantFrom("smlouva", "dílo", "čtvrtek", "zítra");
    const ended = fc
      .tuple(passage, fc.constantFrom(".", "!", "?", "…", "؟"), gap)
      .map((parts) => parts.join(""));
    await assertProperty(
      "after a sentence's end the next word starts with a capital",
      fc.property(
        ended,
        lowercase,
        names,
        locale,
        (before, text, known, tag) => {
          const { text: joined } = joinDictation({
            before,
            text,
            names: known,
            locale: tag,
          });
          expect(joined.trimStart().at(0)).toBe(text.at(0)?.toUpperCase());
        },
      ),
    );
  });
});
