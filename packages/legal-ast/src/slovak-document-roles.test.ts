import { describe, expect, test } from "bun:test";

import {
  isSkOpeningFormula,
  isSkPortalMetadataRow,
  isSkReasoningMarker,
  isSkReasoningTitle,
  isSkStateLine,
  isSkVerdictFormulaLine,
  skSectionHeading,
  skTitleFormulaStart,
} from "./slovak-document-roles";

describe("Slovak Roman section headings", () => {
  test("dividers and titled sections share outline levels", () => {
    for (const numeral of [
      "I",
      "II",
      "III",
      "IV",
      "V",
      "VI",
      "VII",
      "VIII",
      "IX",
      "X",
      "XI",
      "XII",
    ]) {
      expect(skSectionHeading(`${numeral}.`, "reasoning")).toEqual({
        level: 3,
      });
      expect(
        skSectionHeading(` ${numeral}. Ústavná sťažnosť `, "reasoning"),
      ).toEqual({
        level: 3,
      });
      expect(
        skSectionHeading(`${numeral}. A) Argumentácia`, "reasoning"),
      ).toEqual({
        level: 4,
      });
    }
  });

  test("docket citations and numbered paragraphs stay prose", () => {
    for (const text of [
      "II. ÚS 177/04",
      "1. Argumentácia",
      `I. ${"text ".repeat(50)}`,
    ]) {
      expect(skSectionHeading(text, "reasoning")).toBeNull();
    }
  });
});

test("Roman titled items are prose outside reasoning while bare dividers remain structural", () => {
  const sections = ["preamble", "holding", "instruction", "closing"] as const;
  for (const section of sections) {
    expect(skSectionHeading("I. Súd žalobu zamieta.", section)).toBeNull();
    expect(skSectionHeading("I.", section)).toEqual({ level: 3 });
  }
});

describe("the Slovak opening formula", () => {
  test.each([
    "V MENE SLOVENSKEJ REPUBLIKY",
    "V  M E N E   S L O V E N S K E J   R E P U B L I K Y",
    "v mene republiky",
  ])("%j is the formula", (text) => {
    expect(isSkOpeningFormula(text)).toBe(true);
  });

  test.each(["SLOVENSKÁ REPUBLIKA", "S L O V E N S K Á   R E P U B L I K A"])(
    "%j is the state line, not the formula",
    (text) => {
      expect(isSkStateLine(text)).toBe(true);
      expect(isSkOpeningFormula(text)).toBe(false);
    },
  );

  test.each([
    "Slovenská republika, zastúpená ministerstvom",
    "Ústavný súd Slovenskej republiky",
  ])("%j is no state line", (text) => {
    expect(isSkStateLine(text)).toBe(false);
  });

  test("is read off a title it runs on from", () => {
    expect(skTitleFormulaStart("ROZSUDOK V MENE SLOVENSKEJ REPUBLIKY")).toBe(9);
    expect(
      skTitleFormulaStart("TRESTNÝ ROZKAZ  V MENE SLOVENSKEJ REPUBLIKY"),
    ).toBe(16);
    expect(skTitleFormulaStart("ROZSUDOK")).toBeUndefined();
    expect(skTitleFormulaStart("ROZSUDOK V MENE")).toBeUndefined();
    expect(
      skTitleFormulaStart("Súd rozhodol V MENE SLOVENSKEJ REPUBLIKY"),
    ).toBeUndefined();
  });
});

describe("the portal's metadata box", () => {
  test.each([
    "Súd: Okresný súd Martin",
    "Spisová značka: 2T/103/2020",
    "Identifikačné číslo súdneho spisu: 5720011372",
    "Dátum vydania rozhodnutia: 07. 10. 2026",
    "Meno a priezvisko sudcu, VSÚ: Mgr. Mariana Juríková",
    "ECLI: ECLI:SK:OSMT:2026:5720011372.8",
    "ECLI:",
  ])("%j is a row of it", (text) => {
    expect(isSkPortalMetadataRow(text)).toBe(true);
  });

  test.each(["Súd rozhodol takto:", "Okresný súd Martin v senáte zloženom"])(
    "%j is not",
    (text) => {
      expect(isSkPortalMetadataRow(text)).toBe(false);
    },
  );
});

describe("a Slovak criminal verdict's formula lines", () => {
  test.each([
    "uznáva sa za vinného, že",
    "teda",
    "čím spáchal",
    "pričom obžalovaný A. D. sa takéhoto konania dopustil",
    "Za to mu súd ukladá",
  ])("%p is a formula line", (line) => {
    expect(isSkVerdictFormulaLine(line)).toBe(true);
  });

  test.each(["tedaže", "Žalobca uviedol, že", "pričomž"])(
    "%p is not",
    (line) => {
      expect(isSkVerdictFormulaLine(line)).toBe(false);
    },
  );
});

describe("the reasons' heading without its colon", () => {
  test.each([
    "Odôvodnenie",
    "ODÔVODNENIE",
    "O d ô v o d n e n i e",
    "o d ô v o d n e n i e",
  ])("%j is the title and not the marker", (text) => {
    expect(isSkReasoningTitle(text)).toBe(true);
    expect(isSkReasoningMarker(text)).toBe(false);
  });

  test.each([
    "odôvodnenie",
    "Odôvodnenie:",
    "Odôvodnenie rozsudku je zákonné",
    "Odôvodnenie.",
    "riadne odôvodnenie",
    "odôvodnenie rozsudku",
  ])("%j is not", (text) => {
    expect(isSkReasoningTitle(text)).toBe(false);
  });
});
