import type { PropsWithChildren } from "react";

import { IntlProvider } from "use-intl";
import { createTranslator } from "use-intl/core";

import type { UiLocale } from "@stll/locales";

import { CATALOGS } from "@/i18n/catalogs";
import { resolveOutlookLocale } from "@/i18n/locale";
import { getOfficeDisplayLanguage } from "@/lib/office";

/** Outlook's own display language, else the browser's. */
export const outlookLocale = (): UiLocale => {
  const officeLanguage = getOfficeDisplayLanguage();
  return resolveOutlookLocale([
    ...(officeLanguage ? [officeLanguage] : []),
    ...navigator.languages,
  ]);
};

export const translator = createTranslator({
  locale: "en",
  messages: CATALOGS.en,
  namespace: "outlook",
});

export const OutlookIntlProvider = ({
  children,
  locale,
}: PropsWithChildren<{ locale: UiLocale }>) => (
  <IntlProvider locale={locale} messages={CATALOGS[locale]}>
    {children}
  </IntlProvider>
);
