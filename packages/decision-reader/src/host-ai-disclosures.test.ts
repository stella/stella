import { describe, expect, test } from "bun:test";

import { AI_DISCLOSURES } from "@stll/api-contract/ai-disclosure";
import { UI_LOCALES } from "@stll/locales";

import { HOST_AI_DISCLOSURES } from "./host-ai-disclosures";

describe("the host AI disclosures", () => {
  test("cover every host context, in English exactly what agents are told", () => {
    const agentText = Object.fromEntries(
      Object.entries(AI_DISCLOSURES)
        .filter(([, disclosure]) => disclosure.surface === "desktop")
        .map(([context, disclosure]) => [context, disclosure.text]),
    );
    const englishText = Object.fromEntries(
      Object.entries(HOST_AI_DISCLOSURES).map(([context, sentences]) => [
        context,
        sentences.en,
      ]),
    );
    expect(englishText).toEqual(agentText);
  });

  for (const [context, sentences] of Object.entries(HOST_AI_DISCLOSURES)) {
    test(`${context} is said in every UI locale in its own words`, () => {
      for (const locale of UI_LOCALES) {
        const sentence = sentences[locale];
        expect(sentence.trim().length).toBeGreaterThan(0);
        // The brand stays lowercase in every language.
        expect(sentence).toContain("stella");
        expect(sentence).not.toContain("Stella");
        if (locale !== "en") {
          expect(sentence).not.toBe(sentences.en);
        }
      }
    });
  }
});
