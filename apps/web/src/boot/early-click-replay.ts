import earlyClickInitSource from "./early-click-init.js?raw";

type CapturedEarlyClick = {
  readonly element: HTMLElement;
  readonly expanded: string | null;
  readonly href: string;
};

type EarlyClickHandle = {
  readonly release: () => CapturedEarlyClick | null;
};

declare global {
  var __stellaEarlyClick: EarlyClickHandle | undefined;
}

/** Raw inline script source for public SSR document heads. */
export const EARLY_CLICK_SCRIPT: string = earlyClickInitSource;

const isStillVisible = (element: HTMLElement): boolean =>
  element.isConnected &&
  element.getClientRects().length > 0 &&
  getComputedStyle(element).visibility !== "hidden";

const isStillEnabled = (element: HTMLElement): boolean =>
  !(element instanceof HTMLButtonElement && element.disabled) &&
  element.getAttribute("aria-disabled") !== "true";

const hasStateChanged = (
  element: HTMLElement,
  initialExpanded: string | null,
): boolean =>
  element.getAttribute("aria-expanded") !== initialExpanded ||
  "popupOpen" in element.dataset;

/**
 * Releases the pre-hydration click recorder and replays at most one captured
 * disclosure click once the hydrated tree has settled. Cancels if the user
 * clicks again, leaves the page, or if hydration/React replay already changed
 * the control's state or dispatched a click.
 */
export const replayEarlyClick = (): void => {
  const handle = globalThis.__stellaEarlyClick;
  if (!handle) {
    return;
  }
  globalThis.__stellaEarlyClick = undefined;

  const captured = handle.release();
  if (!captured) {
    return;
  }

  let cancelled = false;
  const cancel = () => {
    cancelled = true;
    stopWatching();
  };
  const stopWatching = () => {
    document.removeEventListener("click", cancel, true);
    globalThis.removeEventListener("pagehide", cancel);
    globalThis.removeEventListener("popstate", cancel);
  };

  document.addEventListener("click", cancel, true);
  globalThis.addEventListener("pagehide", cancel);
  globalThis.addEventListener("popstate", cancel);

  requestAnimationFrame(() => {
    stopWatching();
    if (
      cancelled ||
      globalThis.location.href !== captured.href ||
      !isStillVisible(captured.element) ||
      !isStillEnabled(captured.element) ||
      hasStateChanged(captured.element, captured.expanded)
    ) {
      return;
    }
    captured.element.click();
  });
};
