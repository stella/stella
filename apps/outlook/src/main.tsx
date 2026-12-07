import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { panic } from "better-result";

import { Temporal } from "@stll/time";
import { authSkyPhaseAt } from "@stll/ui/auth-sky.logic";

import { App } from "@/app";
import { OutlookIntlProvider } from "@/i18n";
import { waitForOffice } from "@/outlook";

const rootElement = document.querySelector("#root");

if (!rootElement) {
  panic("Root element not found");
}

// The sign-in backdrop's sky follows the local time of day, read once.
document.documentElement.dataset["sky"] = authSkyPhaseAt(
  Temporal.Now.plainTimeISO().hour,
);

const render = () => {
  createRoot(rootElement).render(
    <StrictMode>
      <OutlookIntlProvider>
        <App />
      </OutlookIntlProvider>
    </StrictMode>,
  );
};

waitForOffice()
  .then(render)
  .catch(() => render());
