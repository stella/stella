import { normalizeRedirectTo } from "@/lib/redirect";

/** Loads the page on screen again as a new document. */
export const reloadDocument = (): void => {
  window.location.reload();
};

/** Ends the watch over the load asked for before. */
let watch: AbortController | null = null;

/**
 * Calls `onStay` when the browser asks about unsaved work and the person
 * stays. Which answer they gave is not told: the next task runs once the
 * question is closed, and whoever left only loses this page a moment later.
 */
const watchForStay = (onStay: () => void) => {
  watch?.abort();
  watch = new AbortController();
  window.addEventListener(
    "beforeunload",
    // Added last, so whatever makes the browser ask has already said so.
    ({ defaultPrevented }) => {
      if (defaultPrevented) {
        setTimeout(onStay, 0);
      }
    },
    { once: true, signal: watch.signal },
  );
};

/** Changes the address without telling the router, which would load it. */
const showAddress = (href: string) => {
  History.prototype.replaceState.call(window.history, null, "", href);
};

/**
 * Loads `href`, a path of this site, as a new document in place of this one;
 * anything else leads home. Calls `onStay` when the person keeps this one.
 */
export const startDocument = (href: string, onStay?: () => void): void => {
  const current = new URL(window.location.href);
  const target = new URL(normalizeRedirectTo(href), current);
  if (
    target.pathname !== current.pathname ||
    target.search !== current.search
  ) {
    watchForStay(() => onStay?.());
    window.location.replace(target);
    return;
  }
  // An address that differs only by its fragment scrolls instead of loading.
  watchForStay(() => {
    showAddress(current.href);
    onStay?.();
  });
  showAddress(target.href);
  reloadDocument();
};

/**
 * {@link startDocument} for whoever has nothing left to do in this one:
 * settles only when the person stays.
 */
export const openDocument = async (href: string): Promise<void> => {
  const stayed = Promise.withResolvers<undefined>();
  startDocument(href, () => stayed.resolve(undefined));
  await stayed.promise;
};
