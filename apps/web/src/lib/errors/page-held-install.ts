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

/** Goes on from the held page, unless the person stays with open work. */
const goOn = () => {
  const leave = async () => {
    const { type } = await continueInOpenOrganization();
    if (type === "stayed") {
      reshowPageHeldNotice();
    }
  };
  detached(leave(), "page-held.continue");
};

type HeldPage = Extract<PageHoldChange, { type: "held" }>;
/** A held page whose person has another organization open. */
type HeldBesideOther = Exclude<HeldPage, { reason: "no-organization" }>;

/** Offers the ways on from a held page, named by the organizations read. */
const offerWaysOn = (
  queryClient: QueryClient,
  held: HeldBesideOther,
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
        const reopened = await reopenPageOrganization(organizationId);
        if (Result.isOk(reopened)) {
          await refreshAuthQueries(queryClient);
        }
        return reopened;
      },
      catch: (error) => error,
    });
    const failure = switched.andThen((reopened) => reopened);
    if (Result.isOk(failure)) {
      return;
    }
    // Whoever went on to another page meanwhile has nothing to go back for.
    if (isPageHeld()) {
      const kind = switchFailureOf(failure.error);
      switch (kind) {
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
          kind satisfies never;
          panic(`Unhandled switch failure: ${String(kind)}`);
      }
    }
    notifyUserError(
      failure.error,
      getTranslator()("session.otherOrganization.switchBackFailed"),
    );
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
            open: goOn,
          },
  });
};

/**
 * Shows the notice while a page is held. Apart from the notice itself, so
 * `user-toast`, which shared views import, stays free of the auth client.
 */
export const installPageHeldNotice = (queryClient: QueryClient) => {
  let shown: HeldPage | null = null;
  const offerWithNames = async (held: HeldBesideOther) => {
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
    await queryClient.query({ ...options, staleTime: 0 });
    if (shown === held) {
      offerWaysOn(queryClient, held, { canSwitchBack: true });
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
    detached(offerWithNames(change), "page-held.offer");
  });
  return () => {
    shown = null;
    stopListening();
    endPageHeldNotice();
  };
};
