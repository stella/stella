import { BOOT_NOTICE_ID } from "./browser-update";

// The DOM side of the boot watchdog. It lives apart from browser-update.ts,
// which the gate generator and the e2e specs import without the DOM library.

/**
 * Ends the boot watchdog: the app is running. A slow start may have shown
 * the "something went wrong" bar already; the app works, so it goes.
 */
export const markBooted = (): void => {
  globalThis.__stellaBooted = true;
  document.querySelector(`#${BOOT_NOTICE_ID}`)?.remove();
};
