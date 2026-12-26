import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { graphemesOf, splitForMiddleTruncate } from "./middle-truncate.logic";

// Word characters, the break characters the split snaps to, and graphemes
// built from several code points (a combining mark, a joined emoji, a flag).
const nameCharacter = fc.constantFrom(
  "a",
  "ž",
  "ي",
  "7",
  " ",
  "-",
  "_",
  ".",
  "/",
  "é",
  "👩‍⚖️",
  "🇨🇿",
);
const name = fc
  .array(nameCharacter, { maxLength: 60 })
  .map((characters) => characters.join(""));

describe("splitForMiddleTruncate", () => {
  test("keeps every value whole and cuts only between graphemes", async () => {
    await assertProperty(
      "keeps every value whole and cuts only between graphemes",
      fc.property(name, (value) => {
        const split = splitForMiddleTruncate(value);
        if (split === null) {
          return graphemesOf(value).length < 14 || value.includes("ي");
        }
        const tail = graphemesOf(split.tail).length;
        return (
          split.head + split.tail === value &&
          [...graphemesOf(split.head), ...graphemesOf(split.tail)].join(
            "\u0000",
          ) === graphemesOf(value).join("\u0000") &&
          tail >= 4 &&
          tail <= 16 &&
          graphemesOf(split.head).length >= 4
        );
      }),
      { numRuns: 500 },
    );
  });

  test("starts the tail on a word", () => {
    expect(
      splitForMiddleTruncate("Smlouva o dílo – revize klienta.docx"),
    ).toEqual({ head: "Smlouva o dílo – revize ", tail: "klienta.docx" });
    expect(splitForMiddleTruncate("t3/clone-repo-on-remote-machine")).toEqual({
      head: "t3/clone-repo-on-remote-",
      tail: "machine",
    });
  });

  test("keeps a run in the other direction in one piece", () => {
    expect(
      splitForMiddleTruncate("عقد Master Services Agreement.docx"),
    ).toBeNull();
    expect(
      splitForMiddleTruncate("Smlouva o dílo عقد الخدمات القانونية.docx"),
    ).toBeNull();
  });

  test("splits a right-to-left name with a Latin extension", () => {
    expect(splitForMiddleTruncate("عقد الخدمات القانونية طويل.docx")).toEqual({
      head: "عقد الخدمات القانونية ",
      tail: "طويل.docx",
    });
  });

  test("splits between runs when the cut falls on their border", () => {
    expect(
      splitForMiddleTruncate("Smlouva عقد الخدمات Agreement.docx"),
    ).toEqual({ head: "Smlouva عقد الخدمات ", tail: "Agreement.docx" });
  });

  test("leaves short values whole", () => {
    expect(splitForMiddleTruncate("Smlouva.docx")).toBeNull();
  });
});
