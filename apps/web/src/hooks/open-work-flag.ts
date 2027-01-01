import type { QueryClient } from "@tanstack/react-query";

import { hasWaitingChange } from "@/hooks/asked-on-close";
import { openWorkNow } from "@/hooks/open-work";
import { isTypedTextHeld } from "@/hooks/typed-text";
import { isPageStoring } from "@/lib/account/page-work";
import { detached } from "@/lib/detached";

/** The browser keeps this name for every tab. It is all that a tab tells the
 *  others: that it holds something, never what. */
export const OPEN_WORK_LOCK = "stella-open-work";

/** An editor tells nobody when its text comes or goes. */
const LOOK_AGAIN_MS = 1000;

/** Whether the page holds work that is not stored. An editor that saves as it
 *  is left counts by its text: a document that is only open for editing has
 *  nothing to lose. */
export const isWorkHeld = (queryClient: QueryClient): boolean =>
  hasWaitingChange(queryClient) ||
  isTypedTextHeld() ||
  openWorkNow().some(
    (work) => work.asks !== "when-not-saved" && work.isUnsaved(),
  );

/** Lets the other tabs know of open work here while this one is not in use;
 *  `settle-open-work.ts` reads it. Browsers offer locks only over https. */
export const installOpenWorkFlag = (queryClient: QueryClient): void => {
  if (!("locks" in navigator)) {
    return;
  }
  let flag: PromiseWithResolvers<undefined> | undefined;
  const lower = () => {
    flag?.resolve(undefined);
    flag = undefined;
  };
  const look = () => {
    if (document.hasFocus() || !(isPageStoring() || isWorkHeld(queryClient))) {
      lower();
    } else if (flag === undefined) {
      const raised = Promise.withResolvers<undefined>();
      const hold = async () => await raised.promise;
      flag = raised;
      detached(
        navigator.locks.request(OPEN_WORK_LOCK, { mode: "shared" }, hold),
        "open-work-flag.raise",
      );
    }
  };
  const timer: { current?: ReturnType<typeof setInterval> } = {};
  const watch = () => {
    clearInterval(timer.current);
    timer.current = setInterval(look, LOOK_AGAIN_MS);
    look();
  };
  // A page that opens behind another one never loses the focus.
  watch();
  // Also when a frame of the page takes the cursor: leaving it tells nothing.
  window.addEventListener("blur", watch);
  window.addEventListener("focus", () => {
    clearInterval(timer.current);
    lower();
  });
  // The browser keeps no page for Back that holds a lock.
  window.addEventListener("pagehide", lower);
};
