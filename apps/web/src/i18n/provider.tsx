import type { PropsWithChildren } from "react";

import { IntlProvider, useTranslations } from "use-intl";

import { DialogProvider } from "@stll/ui/dialog-context";
import type { DialogCopyProps } from "@stll/ui/dialog-context";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { MatterIconLocaleProvider } from "@stll/ui/matter-icon";

import { CopyControl } from "@/components/copy-control";
import { PendingTextIntlScope } from "@/components/pending-text";
import { registerOpenWork } from "@/hooks/open-work";
import { registerTypedText } from "@/hooks/typed-text";
import { FormattingProvider } from "@/i18n/formatting-context";
import {
  buildFormattingLocale,
  buildMessageLocale,
  selectLoadedLang,
  selectRenderedMessages,
  synchronizeFormatterTimeZone,
  synchronizeFormattingPreferences,
  useI18nStore,
} from "@/i18n/i18n-store";
import { intlErrorHandlers } from "@/i18n/intl-errors";
import { useHydrationSafeTimeZone } from "@/i18n/time-zone";
import { isPageHeld } from "@/lib/account/page-document";
import { usePresentationPrefs } from "@/lib/account/presentation-prefs/provider";

const holdDirtyForm = () => {
  const release = registerTypedText(() => true);
  // Continuing from a held page replaces its document without closing the dialog.
  const forget = registerOpenWork({
    asks: "with-the-rest",
    isUnsaved: isPageHeld,
  });
  return () => {
    forget();
    release();
  };
};

// The dialog says how it looks: this module loads with every page.
const renderCopy = (props: DialogCopyProps) => <CopyControl {...props} />;

export const DialogTranslations = ({ children }: PropsWithChildren) => {
  const t = useTranslations();
  return (
    <DialogProvider
      holdDirtyForm={holdDirtyForm}
      labels={{
        close: t("common.close"),
        unsavedChanges: t("common.unsavedChangesEscape"),
        unsavedChangesClose: t("common.unsavedChangesClose"),
      }}
      renderCopy={renderCopy}
    >
      {children}
    </DialogProvider>
  );
};

export const I18nProvider = ({ children }: PropsWithChildren) => {
  const { prefs } = usePresentationPrefs();
  const locale = useI18nStore(selectLoadedLang);
  const messages = useI18nStore(selectRenderedMessages);
  const timeZone = useHydrationSafeTimeZone(synchronizeFormatterTimeZone);

  useExternalSyncEffect(
    () =>
      synchronizeFormattingPreferences({
        calendar: prefs.calendar,
        numberingSystem: prefs.numberingSystem,
        region: prefs.region,
        regionalFormat: prefs.regionalFormat,
        weekStart: prefs.weekStart,
      }),
    [
      prefs.calendar,
      prefs.numberingSystem,
      prefs.region,
      prefs.regionalFormat,
      prefs.weekStart,
    ],
  );

  const formattingLocale = buildFormattingLocale({
    lang: locale,
    region: prefs.region,
    regionalFormat: prefs.regionalFormat,
    calendar: prefs.calendar,
    numberingSystem: prefs.numberingSystem,
    weekStart: prefs.weekStart,
  });

  // Messages render in the UI language with the reader's digits, so a
  // plural's `#` matches every number formatted with format.number.
  const messageLocale = buildMessageLocale({
    lang: locale,
    region: prefs.region,
    regionalFormat: prefs.regionalFormat,
    numberingSystem: prefs.numberingSystem,
  });

  return (
    <IntlProvider
      locale={messageLocale}
      messages={messages}
      timeZone={timeZone}
      {...intlErrorHandlers(locale)}
    >
      <MatterIconLocaleProvider locale={locale}>
        <FormattingProvider locale={formattingLocale} timeZone={timeZone}>
          <PendingTextIntlScope formattingLocale={formattingLocale}>
            <DialogTranslations>{children}</DialogTranslations>
          </PendingTextIntlScope>
        </FormattingProvider>
      </MatterIconLocaleProvider>
    </IntlProvider>
  );
};
