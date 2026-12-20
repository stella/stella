import type { Href, ImperativeRouter } from "expo-router";

export type ExitSource = "system" | "close" | "completed";

type LinkedScreenExit = {
  source: ExitSource;
  router: Pick<ImperativeRouter, "back" | "canGoBack" | "replace">;
  focused: boolean;
  fallback: Href;
  beforeClose?: (() => void) | undefined;
  busy?: boolean;
};

/**
 * Android handles ordinary Back itself. A sheet's close action may also
 * need to stop a recording or clear a pending intent. A late save must
 * never pop the screen that replaced its own.
 */
export const leaveLinkedScreen = ({
  source,
  router,
  focused,
  fallback,
  beforeClose,
  busy,
}: LinkedScreenExit) => {
  if (!focused) {
    return false;
  }
  if (source !== "completed" && busy) {
    return true;
  }
  const hasHistory = router.canGoBack();
  if (source === "system" && hasHistory && beforeClose === undefined) {
    return false;
  }
  if (source !== "completed") {
    beforeClose?.();
  }
  if (hasHistory) {
    router.back();
  } else {
    router.replace(fallback);
  }
  return true;
};
