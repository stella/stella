import { Temporal } from "@stll/time";

import { browserStateStorage } from "@/lib/account/browser-storage";
import { serializeStoredJson } from "@/lib/stored-json";

// Apart from `desktop-bridge.ts`, which reads the stash: every member page
// starts with this module, and few ever talk to the desktop app.

export const DESKTOP_ACCOUNT_LINK_HASH = "#desktop-account";
export const DESKTOP_ACCOUNT_LINK_STORAGE_KEY = "stella.desktop-account-link";

export const removeDesktopAccountLinkHash = () => {
  window.history.replaceState(
    null,
    "",
    `${window.location.pathname}${window.location.search}`,
  );
};

/**
 * Moves a desktop linking challenge out of the address bar into this tab's
 * session storage, so it survives a sign-in or organization redirect (which
 * keep only the path and query). The stella desktop row in Settings →
 * Connections consumes it once.
 */
export const stashDesktopAccountLink = () => {
  if (typeof window === "undefined") {
    return;
  }
  const hash = window.location.hash;
  if (!hash.startsWith(`${DESKTOP_ACCOUNT_LINK_HASH}?`)) {
    return;
  }
  browserStateStorage("session").setItem(
    DESKTOP_ACCOUNT_LINK_STORAGE_KEY,
    serializeStoredJson({
      hash,
      savedAt: Temporal.Now.instant().epochMilliseconds,
    }),
  );
  removeDesktopAccountLinkHash();
};
