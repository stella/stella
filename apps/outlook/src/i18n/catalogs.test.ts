import { expect, test } from "bun:test";
import { createTranslator } from "use-intl/core";

import { UI_LOCALES } from "@stll/locales";

import { CATALOGS } from "@/i18n/catalogs";

/** One count for every plural form a shipped language has, and nought. */
const COUNTS = [0, 1, 2, 3, 5, 11, 21, 100] as const;

test.each(UI_LOCALES)(
  "%s counts attachments, pictures and matters",
  (locale) => {
    const failures: string[] = [];
    const t = createTranslator({
      locale,
      messages: CATALOGS[locale],
      namespace: "outlook",
      onError: ({ message }) => {
        failures.push(message);
      },
    });
    for (const count of COUNTS) {
      const email = t("emailWithAttachments", { count });
      const sentences = [
        email,
        t("withoutPictures", { count }),
        t("showMoreMatters", { count }),
        t.markup("draftDates", {
          count,
          dates: (chunks) => chunks,
          list: "8 January",
        }),
        t.markup("filedWithout", {
          count,
          email,
          missing: (chunks) => chunks,
        }),
      ];
      expect(sentences.filter((sentence) => /[{}#<>]/u.test(sentence))).toEqual(
        [],
      );
      expect(sentences.at(-1)).toContain(email);
    }
    expect(failures).toEqual([]);
  },
);

test("French keeps its colon on the line of the word before it", () => {
  const texts = Object.values(CATALOGS.fr.outlook);
  expect(texts.filter((text) => / [:;?!»]/u.test(text))).toEqual([]);
});
