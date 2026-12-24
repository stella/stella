import type { QueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";

import { getTranslator } from "@/i18n/translator";
import { isPageHeld, subscribeToPageHold } from "@/lib/account/page-document";
import type { PageHoldChange } from "@/lib/account/page-document";
import {
  continueInOpenOrganization,
  reopenPageOrganization,
} from "@/lib/account/session-change";
import { HTTP_TOO_MANY_REQUESTS } from "@/lib/auth-client";
import { refreshAuthQueries } from "@/lib/auth-queries";
import { detached } from "@/lib/detached";
import { APIError, isSessionRefusal } from "@/lib/errors/api";
import { AuthClientError } from "@/lib/errors/auth";
import {
  endPageHeldNotice,
  hidePageHeldNotice,
  reshowPageHeldNotice,
  showPageHeldNotice,
} from "@/lib/errors/page-held";
import { notifyUserError } from "@/lib/errors/user-toast";
import { organizationListOptions } from "@/lib/organization/queries";

type SwitchFailure = "session-ended" | "refused" | "unanswered";

/** Whether asking again can open the organization. */
const switchFailureOf = (error: unknown): SwitchFailure => {
  if (!APIError.is(error) && !AuthClientError.is(error)) {
    return "unanswered";
  }
  if (isSessionRefusal(error)) {
    return "session-ended";
  }
  return error.status >= 400 &&
    error.status < 500 &&
    error.status !== HTTP_TOO_MANY_REQUESTS
    ? "refused"
    : "unanswered";
};

type HeldPage = Extract<PageHoldChange, { type: "held" }>;

/** Offers the ways on from a held page, named by the organizations read. */
const offerWaysOn = (
  queryClient: QueryClient,
  held: HeldPage,
  { canSwitchBack }: { canSwitchBack: boolean },
) => {
  const { member, otherOrganizationId, reason } = held;
  const { userId, organizationId } = member;
  if (organizationId === null) {
    return;
  }
  const organizations = queryClient.getQueryData(
    organizationListOptions(userId).queryKey,
  );
  const nameOf = (searched: string | null) =>
    organizations?.find(({ id }) => id === searched)?.name ?? null;

  const switchBack = async () => {
    const switched = await Result.tryPromise({
      try: async () => {
        await reopenPageOrganization(organizationId);
        await refreshAuthQueries(queryClient);
      },
      catch: (error) => error,
    });
    if (Result.isOk(switched)) {
      return;
    }
    // Whoever went on to another page meanwhile has nothing to go back for.
    if (isPageHeld()) {
      const failure = switchFailureOf(switched.error);
      switch (failure) {
        case "session-ended":
          // The notice of an ended session says what to do first.
          hidePageHeldNotice();
          break;
        case "refused":
          offerWaysOn(queryClient, held, { canSwitchBack: false });
          break;
        case "unanswered":
          reshowPageHeldNotice();
          break;
        default:
          failure satisfies never;
          panic(`Unhandled switch failure: ${String(failure)}`);
      }
    }
    notifyUserError(switched.error, getTranslator()("errors.actionFailed"));
  };
  const continueInOther = async () => {
    const { type } = await continueInOpenOrganization();
    if (type === "stayed") {
      reshowPageHeldNotice();
    }
  };

  const otherName = nameOf(otherOrganizationId);
  showPageHeldNotice({
    reason,
    organizationName: nameOf(organizationId),
    switchBack: canSwitchBack
      ? () => detached(switchBack(), "page-held.switch-back")
      : null,
    continueInOther:
      otherName === null
        ? null
        : {
            organizationName: otherName,
            open: () => detached(continueInOther(), "page-held.continue"),
          },
  });
};

/**
 * Shows the notice while a page is held. Apart from the notice itself, so
 * `user-toast`, which shared views import, stays free of the auth client.
 */
export const installPageHeldNotice = (queryClient: QueryClient) => {
  let shown: HeldPage | null = null;
  const offerWithNames = async (held: HeldPage) => {
    offerWaysOn(queryClient, held, { canSwitchBack: true });
    const options = organizationListOptions(held.member.userId);
    const isNamed = [
      held.member.organizationId,
      held.otherOrganizationId,
    ].every(
      (searched) =>
        searched === null ||
        queryClient
          .getQueryData(options.queryKey)
          ?.some(({ id }) => id === searched) === true,
    );
    if (isNamed) {
      return;
    }
    // The other organization can be newer than the list this page read.
    await queryClient.fetchQuery({ ...options, staleTime: 0 });
    if (shown === held) {
      offerWaysOn(queryClient, held, { canSwitchBack: true });
    }
  };
  const stopListening = subscribeToPageHold((change) => {
    if (change.type === "held") {
      shown = change;
      detached(offerWithNames(change), "page-held.offer");
    } else {
      shown = null;
      endPageHeldNotice();
    }
  });
  return () => {
    shown = null;
    stopListening();
    endPageHeldNotice();
  };
};
