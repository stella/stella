import { sleep } from "@stll/concurrency/sleep";

import { isDocumentEnding, isPageHeld } from "@/lib/account/page-document";
import { NO_FRAME_HINTS } from "@/lib/account/presentation-prefs/preferences";
import type { FrameHints } from "@/lib/account/presentation-prefs/preferences";
import {
  getBrowserPresentationPrefs,
  writeBrowserPresentationPrefs,
} from "@/lib/account/presentation-prefs/provider";
import { detached } from "@/lib/detached";

/** A burst of changes (tabs closed together, a matter opening) is one write. */
const WRITE_DELAY_MS = 500;

/** As many rows as the cookie takes. */
const MATTER_ROWS_CEILING = 48;

type SidebarMattersShape = {
  pinned: number;
  recent: number;
  /** -1 while none is unfolded. */
  unfoldedRow: number;
};

/** The sidebar's matters as the cookie keeps them, the unfolded one a capital. */
export const sidebarMatterRows = ({
  pinned,
  recent,
  unfoldedRow,
}: SidebarMattersShape): string =>
  Array.from("p".repeat(pinned) + "r".repeat(recent), (kind, row) =>
    row === unfoldedRow ? kind.toUpperCase() : kind,
  )
    .slice(0, MATTER_ROWS_CEILING)
    .join("");

type FrameHintsKeeperOptions = {
  /** Whether the page still shows the member the browser has open. */
  isCurrent: () => boolean;
  read: () => FrameHints;
  /** Runs `write` once after the delay; returns its cancel. */
  schedule: (write: () => void) => () => void;
  write: (hints: Partial<FrameHints>) => Promise<unknown>;
};

export const createFrameHintsKeeper = ({
  isCurrent,
  read,
  schedule,
  write,
}: FrameHintsKeeperOptions) => {
  let waiting: Partial<FrameHints> = {};
  let cancel: (() => void) | undefined;
  let writing: Promise<unknown> = Promise.resolve();

  const store = async (hints: Partial<FrameHints>) => {
    const kept = read();
    const shape = ({
      matterRoom,
      matterRows,
      paneOpen,
      paneStrip,
      sideRail,
    }: FrameHints) =>
      JSON.stringify([paneOpen, paneStrip, sideRail, matterRows, matterRoom]);
    if (shape({ ...kept, ...hints }) !== shape(kept)) {
      writing = write(hints);
      await writing;
    }
  };
  const flush = () => {
    cancel = undefined;
    const hints = waiting;
    waiting = {};
    if (isCurrent()) {
      detached(store(hints), "frame-hints.write");
    }
  };

  return {
    remember: (hints: Partial<FrameHints>): void => {
      waiting = { ...waiting, ...hints };
      cancel ??= schedule(flush);
    },
    forget: async (): Promise<void> => {
      cancel?.();
      cancel = undefined;
      waiting = {};
      // `read` has a write that is still on its way; the cookie does not, and
      // the write may fail.
      await Promise.allSettled([writing]);
      await store(NO_FRAME_HINTS);
    },
  };
};

const keeper = createFrameHintsKeeper({
  // The hint turns to `visitor` where the browser finds nobody signed in.
  isCurrent: () =>
    !isPageHeld() &&
    !isDocumentEnding() &&
    getBrowserPresentationPrefs().audienceHint !== "visitor",
  read: getBrowserPresentationPrefs,
  schedule: (write) => {
    const timer = setTimeout(write, WRITE_DELAY_MS);
    return () => clearTimeout(timer);
  },
  write: writeBrowserPresentationPrefs,
});

/**
 * Keeps how the app frame stands, for the next page load's first paint. The
 * server draws that paint before it reads any session, so it cannot tell whose
 * frame this is: `forgetFrameHints` removes it wherever the browser goes on to
 * another account or organization, and a page left behind by that adds nothing.
 */
export const rememberFrameHints = keeper.remember;

/** Long enough for the write; a page that waits for it goes on regardless. */
const FORGET_WAIT_MS = 1000;

/**
 * Nothing of the member's frame stays, waiting writes included: at a sign-in
 * and when another organization is opened. A sign-out is written with the
 * audience hint (`AudienceHintSync`). Settles once the
 * cookie is written, so the next document is asked for without it.
 */
export const forgetFrameHints = async (): Promise<void> => {
  const forgotten = keeper.forget();
  detached(forgotten, "frame-hints.forget");
  await Promise.race([Promise.allSettled([forgotten]), sleep(FORGET_WAIT_MS)]);
};
