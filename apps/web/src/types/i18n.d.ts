import type { ReactNode } from "react";

import type { IntlConfig } from "use-intl";

import type FolioMessages from "@stll/folio-core/i18n/messages/messages";

import type { CoreMessages, LocaleMessages } from "@/i18n/i18n-store";
import type I18nMessages from "@/i18n/langs/messages.gen";

type LocalizedIntlProviderProps = Omit<IntlConfig, "messages"> & {
  children: ReactNode;
  // A locale's whole catalog, or the shell's `core` domain for the views that
  // render before one is ready (root pending, error and not found).
  messages: LocaleMessages | CoreMessages;
};

declare module "use-intl" {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- module augmentation requires interface merging
  interface AppConfig {
    // loadLocaleMessages merges Folio's editor catalog under the app's keys.
    Messages: I18nMessages & {
      folio: Pick<
        FolioMessages["folio"],
        "loadDocumentFailedTitle" | "readOnlyReason"
      >;
    };
  }

  // AppConfig.Messages intentionally keeps the source-language literals so
  // useTranslations can infer ICU arguments. At runtime, IntlProvider accepts
  // the same total catalog shape with localized string leaves.
  function IntlProvider(props: LocalizedIntlProviderProps): React.JSX.Element;
}
