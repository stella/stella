import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { panic } from "better-result";

import { Temporal } from "@stll/time";
import { authSkyPhaseAt } from "@stll/ui/auth-sky.logic";

import { App } from "@/app";
import { OutlookIntlProvider, outlookLocale } from "@/i18n";
import { setPageLocale } from "@/i18n/locale";
import { paneStorage } from "@/lib/device-storage";
import { recordPaneStart } from "@/lib/first-start";
import type { PaneStart } from "@/lib/first-start";
import { getOfficeRuntime } from "@/lib/office";
import { followOutlookTheme } from "@/lib/outlook-theme";
import { waitForOffice } from "@/outlook";

const rootElement = document.querySelector("#root");

if (!rootElement) {
  panic("Root element not found");
}

// The sign-in backdrop's sky follows the local time of day, read once.
document.documentElement.dataset["sky"] = authSkyPhaseAt(
  Temporal.Now.plainTimeISO().hour,
);

const render = (start: PaneStart) => {
  followOutlookTheme((isDark) => {
    document.documentElement.classList.toggle("dark", isDark);
  });
  const locale = outlookLocale();
  setPageLocale(locale);
  createRoot(rootElement).render(
    <StrictMode>
      <OutlookIntlProvider locale={locale}>
        <App start={start} />
      </OutlookIntlProvider>
    </StrictMode>,
  );
};

waitForOffice()
  .then(() =>
    render(
      recordPaneStart({
        partitionKey: getOfficeRuntime()?.context.partitionKey,
        storage: paneStorage(),
      }),
    ),
  )
  // An Office that never answers must not wait for an opening.
  .catch(() => render("unknown"));
