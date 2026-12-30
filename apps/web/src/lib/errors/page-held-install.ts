import type { QueryClient } from "@tanstack/react-query";
import { Result } from "better-result";

import { subscribeToPageHold } from "@/lib/account/page-document";
import type { PageHoldChange } from "@/lib/account/page-document";
import { getAnalytics } from "@/lib/analytics/provider";
import { detached } from "@/lib/detached";
import {
  endPageHeldNotice,
  reshowPageHeldNotice,
  showPageHeldNotice,
} from "@/lib/errors/page-held";
import type { HeldBesideOther } from "@/lib/errors/page-held-ways-on";
import { organizationListOptions } from "@/lib/organization/list-options";

const captureHeldFailure = (error: unknown, step: "continue" | "offer") => {
  getAnalytics().captureError(error, {
    fingerprintKey: `page-held:${step}`,
    scope: { type: "handler", handlerId: `page-held.${step}` },
  });
};

/** Goes on from the held page, unless the person stays with open work. */
const goOn = () => {
  const leave = async () => {
    const left = await Result.tryPromise({
      try: async () => {
        const { continueInOpenOrganization } =
          await import("@/lib/account/session-change");
        return await continueInOpenOrganization();
      },
      catch: (error) => error,
    });
    if (Result.isError(left) || left.value.type === "stayed") {
      reshowPageHeldNotice();
    }
    if (Result.isError(left)) {
      captureHeldFailure(left.error, "continue");
    }
  };
  detached(leave(), "page-held.continue");
};

const loadPageHeldWaysOn = async () =>
  await import("@/lib/errors/page-held-ways-on");

/** Without its ways on the notice has no button: one more try by itself. */
const LOAD_RETRY = { times: 1, delayMs: 1000, backoff: "constant" } as const;

type InstallPageHeldNoticeOptions = {
  loadWaysOn?: typeof loadPageHeldWaysOn;
};

/**
 * Shows the notice while a page is held. What it offers loads with the first
 * held page: few pages are ever held, and every page starts with this module.
 */
export const installPageHeldNotice = (
  queryClient: QueryClient,
  { loadWaysOn = loadPageHeldWaysOn }: InstallPageHeldNoticeOptions = {},
) => {
  let shown: PageHoldChange | null = null;
  let originalName: string | null = null;
  const installed = new AbortController();
  const offerWaysOn = async (held: HeldBesideOther) => {
    const isStillShown = () => shown === held;
    const loaded = await Result.tryPromise(
      { try: async () => await loadWaysOn(), catch: (error) => error },
      { retry: LOAD_RETRY },
    );
    if (!isStillShown()) {
      return;
    }
    if (Result.isError(loaded)) {
      captureHeldFailure(loaded.error, "offer");
      // Whoever comes back to the page gets another try.
      window.addEventListener(
        "focus",
        () => {
          if (isStillShown()) {
            detached(offerWaysOn(held), "page-held.offer");
          }
        },
        { once: true, signal: installed.signal },
      );
      return;
    }
    await loaded.value.offerPageHeldWaysOn({
      queryClient,
      held,
      originalName,
      goOn,
      isStillShown,
    });
  };
  const stopListening = subscribeToPageHold((change) => {
    if (change.type !== "held") {
      shown = null;
      originalName = null;
      endPageHeldNotice();
      return;
    }
    // A refresh in the new session can replace the list with just the other
    // organization. Keep the name the original page was allowed to show.
    if (shown?.type !== "held" || shown.member !== change.member) {
      originalName =
        queryClient
          .getQueryData(organizationListOptions(change.member.userId).queryKey)
          ?.find(({ id }) => id === change.member.organizationId)?.name ?? null;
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
    installed.abort();
    shown = null;
    stopListening();
    endPageHeldNotice();
  };
};
