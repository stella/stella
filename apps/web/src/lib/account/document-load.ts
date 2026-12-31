import {
  endSessionPage,
  isSessionPageOver,
} from "@/lib/account/session-document";
import { normalizeRedirectTo } from "@/lib/redirect";

/** Who the next document is for. Another person's never waits for this page:
 *  nothing on it shows or asks any more. */
export type NextDocumentFor = "same-person" | "another-person";

const endPageFor = (nextFor: NextDocumentFor) => {
  if (nextFor === "another-person") {
    endSessionPage();
  }
};

/** Loads the page on screen again as a new document. */
export const reloadDocument = (
  nextFor: NextDocumentFor = "same-person",
): void => {
  endPageFor(nextFor);
  window.location.reload();
};

/** Changes the address without telling the router, which would load it. */
const showAddress = (href: string) => {
  History.prototype.replaceState.call(window.history, null, "", href);
};

/** What is on screen while the next document is on its way. */
type Leaving = {
  /** The address of the page itself, which comes back when the person stays. */
  readonly shown: string;
  /** Everyone who asked for a next document since. */
  readonly onStay: readonly (() => void)[];
  /** Ends when a later load takes over, or the person stays. */
  readonly watch: AbortController;
};

let leaving: Leaving | null = null;

/** The person keeps the page. One whose session is over has nothing to go
 *  back to: it waits for the next load. */
const stay = ({ shown, onStay, watch }: Leaving) => {
  if (watch.signal.aborted || isSessionPageOver()) {
    return;
  }
  watch.abort();
  leaving = null;
  showAddress(shown);
  for (const listener of onStay) {
    listener();
  }
};

type StartDocumentOptions = {
  /** The page on screen, for whoever asks once the router has gone on to the
   *  next address. */
  shown?: string | undefined;
  /** Called when the browser asks about unsaved work and the person stays. */
  onStay: () => void;
  nextFor?: NextDocumentFor;
};

/**
 * Has the next load answer for the ones asked for before it, too. Which answer
 * the person gives the browser is not told: the next task runs once the
 * question is closed, and whoever left only loses this page a moment later.
 */
const watchLeaving = ({ shown, onStay }: StartDocumentOptions) => {
  const { href } = window.location;
  leaving?.watch.abort();
  const next: Leaving = {
    shown:
      shown === undefined
        ? (leaving?.shown ?? href)
        : new URL(shown, href).href,
    onStay: leaving === null ? [onStay] : [...leaving.onStay, onStay],
    watch: new AbortController(),
  };
  leaving = next;
  window.addEventListener(
    "beforeunload",
    // Added last, so whatever makes the browser ask has already said so.
    ({ defaultPrevented }) => {
      if (defaultPrevented) {
        setTimeout(stay, 0, next);
      }
    },
    { once: true, signal: next.watch.signal },
  );
};

/**
 * Loads `href`, a path of this site, as a new document in place of this one;
 * anything else leads home.
 */
export const startDocument = (
  href: string,
  options: StartDocumentOptions,
): void => {
  endPageFor(options.nextFor ?? "same-person");
  watchLeaving(options);
  const current = new URL(window.location.href);
  const target = new URL(normalizeRedirectTo(href), current);
  if (
    target.pathname !== current.pathname ||
    target.search !== current.search
  ) {
    window.location.replace(target);
    return;
  }
  // An address that differs only by its fragment scrolls instead of loading.
  showAddress(target.href);
  reloadDocument();
};

/**
 * {@link startDocument} for whoever has nothing left to do in this one:
 * settles only when the person stays.
 */
export const openDocument = async (href: string): Promise<void> => {
  const stayed = Promise.withResolvers<undefined>();
  startDocument(href, { onStay: () => stayed.resolve(undefined) });
  await stayed.promise;
};
