import { expect, test } from "bun:test";

import type { DecisionCitationMetadata } from "@/components/references/decision-citation-chip.logic";
import { inlineDecisionCitationText } from "@/components/references/inline-decision-citation.logic";

const decision = {
  decisionId: "00000000-0000-4000-8000-000000000001",
  court: "Nejvyšší soud",
  courtShortCode: "NS",
  caseNumber: "30 Cdo 1/2020",
  decisionDate: null,
  readerUrl: "/law/cz/decisions/00000000-0000-4000-8000-000000000001",
  originalUrl: null,
} satisfies DecisionCitationMetadata;

const text = (
  citingText: string,
  leadIn: string,
  paragraphMark: string | null = "¶ 6",
) =>
  inlineDecisionCitationText({ citingText, leadIn, decision, paragraphMark });

test("prose that names the court keeps the court's code out", () => {
  expect(text("", "Shodně NS ")).toBe("30 Cdo 1/2020 ¶ 6");
  expect(text("", "Shodně Nejvyšší soud ")).toBe("30 Cdo 1/2020 ¶ 6");
});

test("bare court abbreviation inside citing text is unified into one court code", () => {
  expect(text("NS 30 Cdo 1/2020", "Podle ")).toBe("NS 30 Cdo 1/2020 ¶ 6");
  expect(text("(NS 30 Cdo 1/2020)", "")).toBe("(NS 30 Cdo 1/2020 ¶ 6)");
});

test("prose that does not name the court gets its code before the number", () => {
  expect(text("", "Shodně ")).toBe("NS 30 Cdo 1/2020 ¶ 6");
  expect(text("ve věci 30 Cdo 1/2020", "")).toBe(
    "ve věci NS 30 Cdo 1/2020 ¶ 6",
  );
});

test("the paragraph goes with the number, before closing punctuation", () => {
  expect(text("(NS 30 Cdo 1/2020)", "")).toBe("(NS 30 Cdo 1/2020 ¶ 6)");
  expect(text("NS 30 Cdo 1/2020,", "")).toBe("NS 30 Cdo 1/2020 ¶ 6,");
});

test("a citation with no paragraph reads as the case alone", () => {
  expect(text("", "Shodně ", null)).toBe("NS 30 Cdo 1/2020");
});

test("citing words that do not name the case stay and the citation follows", () => {
  expect(text("podle soudu", "")).toBe("podle soudu NS 30 Cdo 1/2020 ¶ 6");
});
