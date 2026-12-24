import type { QueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";

import type { PageMember } from "@stll/api-contract/page-member";

import { getTranslator } from "@/i18n/translator";
import { isPageHeldFor, subscribeToPageHold } from "@/lib/account/page-hold";
import { authClient, HTTP_TOO_MANY_REQUESTS } from "@/lib/auth-client";
import { refreshAuthQueries } from "@/lib/auth-queries";
import { detached } from "@/lib/detached";
import { APIError, isSessionRefusal } from "@/lib/errors/api";
import { AuthClientError, toAuthClientError } from "@/lib/errors/auth";
import {
  endPageHeldNotice,
  hidePageHeldNotice,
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

/** Offers the way back to the organization of a held page. */
const offerSwitchBack = (queryClient: QueryClient, member: PageMember) => {
  const { userId, organizationId } = member;
  const organizationName =
    queryClient
      .getQueryData(organizationListOptions(userId).queryKey)
      ?.find(({ id }) => id === organizationId)?.name ?? null;

  const switchBack = async () => {
    const switched = await Result.tryPromise({
      try: async () => {
        const { error } = await authClient.organization.setActive({
          organizationId,
        });
        if (error) {
          throw toAuthClientError(error);
        }
        await refreshAuthQueries(queryClient);
      },
      catch: (error) => error,
    });
    if (Result.isOk(switched)) {
      return;
    }
    // Whoever went on to another page meanwhile has nothing to go back for.
    if (isPageHeldFor(member)) {
      const failure = switchFailureOf(switched.error);
      switch (failure) {
        case "session-ended":
          // The notice of an ended session says what to do first.
          hidePageHeldNotice();
          break;
        case "refused":
          showPageHeldNotice({ organizationName, switchBack: null });
          break;
        case "unanswered":
          offerSwitchBack(queryClient, member);
          break;
        default:
          failure satisfies never;
          panic(`Unhandled switch failure: ${String(failure)}`);
      }
    }
    notifyUserError(switched.error, getTranslator()("errors.actionFailed"));
  };

  showPageHeldNotice({
    organizationName,
    switchBack: () => detached(switchBack(), "page-held.switch-back"),
  });
};

/**
 * Shows the notice while a page is held. Apart from the notice itself, so
 * `user-toast`, which shared views import, stays free of the auth client.
 */
export const installPageHeldNotice = (queryClient: QueryClient) => {
  const stopListening = subscribeToPageHold((change) => {
    if (change.type === "held") {
      offerSwitchBack(queryClient, change.member);
    } else {
      endPageHeldNotice();
    }
  });
  return () => {
    stopListening();
    endPageHeldNotice();
  };
};
