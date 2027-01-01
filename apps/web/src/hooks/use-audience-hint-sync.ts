import { useExternalSyncEffect } from "@stll/ui/effects";

import { useClientAuthStatus } from "@/hooks/use-client-auth-status";
import { NO_FRAME_HINTS } from "@/lib/account/presentation-prefs/preferences";
import {
  getBrowserPresentationPrefs,
  writeBrowserPresentationPrefs,
} from "@/lib/account/presentation-prefs/provider";
import { detached } from "@/lib/detached";

/** Keeps the public pages' first paint on the side of the last answer. */
export const useAudienceHintSync = () => {
  const { status } = useClientAuthStatus();

  useExternalSyncEffect(() => {
    // A session still being read, or one that could not be, says nothing.
    if (status !== "authenticated" && status !== "anonymous") {
      return;
    }
    const audienceHint = status === "authenticated" ? "member" : "visitor";
    if (getBrowserPresentationPrefs().audienceHint === audienceHint) {
      return;
    }
    detached(
      writeBrowserPresentationPrefs({
        audienceHint,
        // Signed out: nothing of the member's frame stays.
        ...(status === "anonymous" && NO_FRAME_HINTS),
      }),
      "audience-hint.write",
    );
  }, [status]);
};
