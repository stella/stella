import type { UiLocale } from "@stll/locales";

import { resolveOutlookLocale, setPageLocale } from "@/i18n/locale";

import { signInWindow as ar } from "./langs/ar.json";
import { signInWindow as cs } from "./langs/cs.json";
import { signInWindow as de } from "./langs/de.json";
import { signInWindow as en } from "./langs/en.json";
import { signInWindow as es } from "./langs/es.json";
import { signInWindow as et } from "./langs/et.json";
import { signInWindow as fr } from "./langs/fr.json";
import { signInWindow as hu } from "./langs/hu.json";
import { signInWindow as it } from "./langs/it.json";
import { signInWindow as lt } from "./langs/lt.json";
import { signInWindow as lv } from "./langs/lv.json";
import { signInWindow as pl } from "./langs/pl.json";
import { signInWindow as ptBR } from "./langs/pt-BR.json";
import { signInWindow as sk } from "./langs/sk.json";

type SignInWindowMessages = typeof en;

/**
 * The few sentences the sign-in window's own pages can show. They only pass
 * the sign-in on, so they load these and none of the pane's texts.
 */
const MESSAGES = {
  ar,
  cs,
  de,
  en,
  es,
  et,
  fr,
  hu,
  it,
  lt,
  lv,
  pl,
  "pt-BR": ptBR,
  sk,
} as const satisfies Record<UiLocale, SignInWindowMessages>;

/** Shows one of them in the browser's language: Outlook's is not known here. */
export const showInSignInWindow = (message: keyof SignInWindowMessages) => {
  const locale = resolveOutlookLocale(navigator.languages);
  setPageLocale(locale);
  document.body.textContent = MESSAGES[locale][message];
};
