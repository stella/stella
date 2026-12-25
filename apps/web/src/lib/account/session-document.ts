import { setLeavePhase } from "@/hooks/open-work";
import { hasCurrentTabStorageOwner } from "@/lib/account/user-scoped-storage";

/** Whether the page on screen has left with its session. */
export const isSessionPageOver = (): boolean =>
  document.documentElement.hidden === true;

/** The step every end of a session takes, in this tab, another or a page the
 *  browser had stored: nothing on it shows or asks again. */
export const endSessionPage = () => {
  setLeavePhase("page-ends");
  document.documentElement.hidden = true;
};

export const listenForSessionDocumentRestore = (listener: () => void) => {
  const onPageShow = (event: PageTransitionEvent) => {
    if (!event.persisted) {
      return;
    }
    if (!hasCurrentTabStorageOwner()) {
      endSessionPage();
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
