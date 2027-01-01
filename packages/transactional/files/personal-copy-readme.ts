import type { UiLocale } from "@stll/locales";

import { getTranslator } from "../i18n/translate";

/** What a person reads first in the copy of their own data. */
export const personalCopyReadme = (lang: UiLocale) =>
  getTranslator(lang)("personalCopy.otherChats");
