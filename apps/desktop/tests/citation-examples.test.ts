import { describe, expect, test } from "bun:test";

import { UI_LOCALES } from "@stll/locales";
import {
  citationLanguagesOf,
  writeCitations,
} from "@stll/transcript/citations";

import type en from "../src/i18n/langs/en.json";

/** The quoted parts of a message, in any language's quotation marks. */
const quotedIn = (message: string): (string | undefined)[] =>
  Array.from(message.matchAll(/[“„«] ?(.+?) ?[“”»]/gu), ([, quoted]) => quoted);

describe("the citation setting", () => {
  test.each(UI_LOCALES)(
    "%s has citation rules, and they write its example",
    async (locale) => {
      const languages = citationLanguagesOf([locale]);
      expect(languages).toHaveLength(1);

      const catalog: typeof en = await Bun.file(
        new URL(`../src/i18n/langs/${locale}.json`, import.meta.url),
      ).json();
      const [spoken = "", written, ...rest] = quotedIn(
        catalog.dictation.citations.description,
      );
      expect(rest).toEqual([]);
      expect(written).toBe(writeCitations(spoken, languages));
      expect(written).not.toBe(spoken);
    },
  );
});
