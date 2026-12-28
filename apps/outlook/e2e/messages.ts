import { readFileSync } from "node:fs";

import type { UiLocale } from "@stll/locales";

import type { OutlookMessages } from "@/i18n/catalogs";

/**
 * The words the add-in shows in a language, read from its file: Node, which
 * lists these tests, imports no JSON the way the add-in's own bundle does.
 */
export const messagesIn = (locale: UiLocale): OutlookMessages => {
  const file = new URL(`../src/i18n/langs/${locale}.json`, import.meta.url);
  // SAFETY: `catalogs.ts` types every one of these files by the English one,
  // so a file of another shape fails typecheck there.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
  return JSON.parse(readFileSync(file, "utf-8")) as OutlookMessages;
};
