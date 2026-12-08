import { startTransition, StrictMode } from "react";
import { hydrateRoot } from "react-dom/client";

import { StartClient } from "@tanstack/react-start/client";

import { RenderStormCanary } from "@/components/render-storm-canary";
import { getAnalytics } from "@/lib/analytics/provider";
import { createRootCaughtErrorHandler } from "@/lib/analytics/root-caught-error";
import { createRootRecoverableErrorHandler } from "@/lib/analytics/root-recoverable-error";
import { bootStopped } from "@/lib/browser-support/browser-update";
import { detached } from "@/lib/detached";

const hydrate = () => {
  // The boot gate already told the user why the app cannot run here; the
  // document it rendered is not the server's, so there is nothing to hydrate.
  if (bootStopped()) {
    return;
  }
  startTransition(() => {
    hydrateRoot(
      document,
      <StrictMode>
        <RenderStormCanary>
          <StartClient />
        </RenderStormCanary>
      </StrictMode>,
      {
        onCaughtError: createRootCaughtErrorHandler(getAnalytics),
        onRecoverableError: createRootRecoverableErrorHandler(
          getAnalytics,
          window,
        ),
      },
    );
  });
};

// Router hydration restores the server's locale and presentation preferences
// before React renders the document.
detached(Promise.resolve().then(hydrate), "client.hydration");
