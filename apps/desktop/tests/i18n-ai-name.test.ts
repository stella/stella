import { describe, expect, test } from "bun:test";

import { UI_LOCALES } from "@stll/locales";

import { catalogOf } from "./catalog-messages";

/** stella's AI by any abbreviation, joined to a word or not. */
const AI_NAME = /stella (?:AI|DI|IA|KI|MI)(?!\p{L})/gu;

/** Arabic writes it in words. */
const AI_NAME_IN_WORDS = /الذكاء الاصطناعي في stella/gu;

describe("stella's AI has one name in a language", () => {
  for (const locale of UI_LOCALES) {
    test(locale, () => {
      const names = new Set(
        [...catalogOf(locale).values()].flatMap((text) => [
          ...(text.match(AI_NAME) ?? []),
          ...(text.match(AI_NAME_IN_WORDS) ?? []),
        ]),
      );
      expect([...names]).toHaveLength(1);
    });
  }
});
