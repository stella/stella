import { createTranslator } from "use-intl/core";

import { getUiLocaleDirection } from "@stll/locales";
import type { TextDirection, UiLocale } from "@stll/locales";

import ar from "./langs/ar.json";
import cs from "./langs/cs.json";
import de from "./langs/de.json";
import en from "./langs/en.json";
import es from "./langs/es.json";
import et from "./langs/et.json";
import fr from "./langs/fr.json";
import hu from "./langs/hu.json";
import it from "./langs/it.json";
import lt from "./langs/lt.json";
import lv from "./langs/lv.json";
import pl from "./langs/pl.json";
import ptBr from "./langs/pt-BR.json";
import sk from "./langs/sk.json";

const langMessages = {
  en,
  ar,
  cs,
  de,
  es,
  et,
  fr,
  hu,
  it,
  lt,
  lv,
  pl,
  "pt-BR": ptBr,
  sk,
} as const satisfies Record<UiLocale, unknown>;

export type SupportedLang = UiLocale;

/** Document direction for an email's `<Html>` so RTL locales lay out correctly. */
export const getEmailDirection = (lang: SupportedLang): TextDirection =>
  getUiLocaleDirection(lang);

export const getTranslator = (lang: SupportedLang) =>
  createTranslator({
    locale: lang,
    messages: langMessages[lang],
  });
