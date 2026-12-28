import type { QueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";

import { getTranslator } from "@/i18n/translator";
import { isPageHeld } from "@/lib/account/page-document";
import type { PageHoldChange } from "@/lib/account/page-document";
import { reopenPageOrganization } from "@/lib/account/session-change";
import { refreshAuthQueries } from "@/lib/auth-queries";
import { detached } from "@/lib/detached";
import {
  APIError,
  HTTP_TOO_MANY_REQUESTS,
  isSessionRefusal,
} from "@/lib/errors/api";
import { AuthClientError } from "@/lib/errors/auth";
import {
  hidePageHeldNotice,
  reshowPageHeldNotice,
  showPageHeldNotice,
} from "@/lib/errors/page-held";
import {
  isOrganizationSignInRequired,
  openAnotherSignIn,
} from "@/lib/errors/session-expired";
import { notifyUserError } from "@/lib/errors/user-toast";
import { organizationListOptions } from "@/lib/organization/queries";

/** A held page whose person has another organization open. */
export type HeldBesideOther = Exclude<
  Extract<PageHoldChange, { type: "held" }>,
  { reason: "no-organization" }
>;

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

type OfferWaysOnOptions = {
  canSwitchBack: boolean;
  originalName: string | null;
  goOn: () => void;
};

/** Offers the ways on from a held page, named by the organizations read. */
const offerWaysOn = (
  queryClient: QueryClient,
  held: HeldBesideOther,
  { canSwitchBack, goOn, originalName }: OfferWaysOnOptions,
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
  const organizationName = nameOf(organizationId) ?? originalName;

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
      if (
        isOrganizationSignInRequired(failure.error) &&
        organizationName !== null
      ) {
        showPageHeldNotice({
          reason: "company-sign-in",
          organizationName,
          signIn: () =>
            openAnotherSignIn(
              window.location.pathname +
                window.location.search +
                window.location.hash,
            ),
        });
        return;
      }
      const kind = switchFailureOf(failure.error);
      switch (kind) {
        case "session-ended":
          // The notice of an ended session says what to do first.
          hidePageHeldNotice();
          break;
        case "refused":
          offerWaysOn(queryClient, held, {
            canSwitchBack: false,
            goOn,
            originalName,
          });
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
    organizationName,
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

type OfferPageHeldWaysOnOptions = {
  originalName: string | null;
  queryClient: QueryClient;
  held: HeldBesideOther;
  goOn: () => void;
  isStillShown: () => boolean;
};

/** Adds the ways on to the notice of a held page, by the organizations' names. */
export const offerPageHeldWaysOn = async ({
  originalName,
  queryClient,
  held,
  goOn,
  isStillShown,
}: OfferPageHeldWaysOnOptions) => {
  offerWaysOn(queryClient, held, { canSwitchBack: true, goOn, originalName });
  const options = organizationListOptions(held.member.userId);
  const isNamed = [held.member.organizationId, held.otherOrganizationId].every(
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
  if (isStillShown()) {
    offerWaysOn(queryClient, held, { canSwitchBack: true, goOn, originalName });
  }
};
