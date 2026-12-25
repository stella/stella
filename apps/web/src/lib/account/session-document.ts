import { setLeavePhase } from "@/hooks/open-work";
import { hasCurrentTabStorageOwner } from "@/lib/account/user-scoped-storage";

export const hideSessionDocument = () => {
  document.documentElement.hidden = true;
};

/** Whether the page on screen has left with its session. */
export const isSessionPageOver = (): boolean => document.documentElement.hidden;

/** The step every sign-out takes, in this tab or another: the page goes with
 *  its session, so nothing on it shows or asks again. */
export const endSessionPage = () => {
  setLeavePhase("page-ends");
  hideSessionDocument();
};

export const listenForSessionDocumentRestore = (listener: () => void) => {
  const onPageShow = (event: PageTransitionEvent) => {
    if (!event.persisted) {
      return;
    }
    if (!hasCurrentTabStorageOwner()) {
      hideSessionDocument();
      window.location.reload();
      return;
    }
    listener();
  };
  window.addEventListener("pageshow", onPageShow);
  return () => {
    window.removeEventListener("pageshow", onPageShow);
  };
};
