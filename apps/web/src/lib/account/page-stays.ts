/** What opens an address without leaving the page. A download that fails is
 *  the exception: its error page takes the place of this one. */
type StayingFor = "download" | "other-app";

/** How long after the click the browser may still ask. Chromium asks within the
 *  click; WebKit asks shortly after it, and only before a download. */
const ASKS_WITHIN_MS = {
  download: 250,
  "other-app": 0,
} as const satisfies Record<StayingFor, number>;

let staying: StayingFor | null = null;

/** Why the address being opened leaves the page where it is, if it does. */
export const pageStaysFor = (): StayingFor | null => staying;

/**
 * Tells that the address opened next leaves the page where it is. The browser
 * asks about unsaved work before it knows that.
 */
export const pageStays = (next: StayingFor): void => {
  staying = next;
  setTimeout(() => {
    staying = null;
  }, ASKS_WITHIN_MS[next]);
};
