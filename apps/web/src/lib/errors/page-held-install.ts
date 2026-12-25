import type { QueryClient } from "@tanstack/react-query";

import { subscribeToPageHold } from "@/lib/account/page-document";
import type { PageHoldChange } from "@/lib/account/page-document";
import { detached } from "@/lib/detached";
import {
  endPageHeldNotice,
  reshowPageHeldNotice,
  showPageHeldNotice,
} from "@/lib/errors/page-held";
import type { HeldBesideOther } from "@/lib/errors/page-held-ways-on";

/** Goes on from the held page, unless the person stays with open work. */
const goOn = () => {
  const leave = async () => {
    const { continueInOpenOrganization } =
      await import("@/lib/account/session-change");
    const { type } = await continueInOpenOrganization();
    if (type === "stayed") {
      reshowPageHeldNotice();
    }
  };
  detached(leave(), "page-held.continue");
};

/**
 * Shows the notice while a page is held. What it offers loads with the first
 * held page: few pages are ever held, and every page starts with this module.
 */
export const installPageHeldNotice = (queryClient: QueryClient) => {
  let shown: PageHoldChange | null = null;
  const offerWaysOn = async (held: HeldBesideOther) => {
    const isStillShown = () => shown === held;
    const { offerPageHeldWaysOn } =
      await import("@/lib/errors/page-held-ways-on");
    if (isStillShown()) {
      await offerPageHeldWaysOn({ queryClient, held, goOn, isStillShown });
    }
  };
  const stopListening = subscribeToPageHold((change) => {
    if (change.type !== "held") {
      shown = null;
      endPageHeldNotice();
      return;
    }
    shown = change;
    if (change.reason === "no-organization") {
      showPageHeldNotice({ reason: change.reason, goOn });
      return;
    }
    // The person hears at once that nothing was saved.
    showPageHeldNotice({
      reason: change.reason,
      organizationName: null,
      switchBack: null,
      continueInOther: null,
    });
    detached(offerWaysOn(change), "page-held.offer");
  });
  return () => {
    shown = null;
    stopListening();
    endPageHeldNotice();
  };
};
