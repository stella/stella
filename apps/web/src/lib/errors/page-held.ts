import { panic } from "better-result";

import { getCoreTranslator, getTranslator } from "@/i18n/translator";
import { pageNotices } from "@/lib/account/page-notices";
import { APIError, isPageRefusal } from "@/lib/errors/api";

type OtherOrganizationNotice = {
  readonly reason: "save-refused" | "send-refused" | "elsewhere";
  /** Null while the page has not read the name of its organization. */
  readonly organizationName: string | null;
  /** Opens the page's organization again; null once that was refused. */
  readonly switchBack: (() => void) | null;
  /** Goes on in the organization the browser has open; null without its name. */
  readonly continueInOther: {
    readonly organizationName: string;
    readonly open: () => void;
  } | null;
};

type PageHeldNotice =
  | OtherOrganizationNotice
  | {
      readonly reason: "company-sign-in";
      readonly organizationName: string | null;
      readonly signIn: () => void;
    }
  /** Nothing can be saved here any more; the text stays to be copied. */
  | { readonly reason: "no-organization"; readonly goOn: () => void };

/** What the notice says while the page is held; null for any other page. */
let notice: PageHeldNotice | null = null;
// A later refusal or a late list of names changes the wording, not whether
// this page's organization can be reopened.
let returnRefused = false;

const descriptionOf = ({
  reason,
  organizationName,
  switchBack,
}: OtherOrganizationNotice): string | undefined => {
  const t = getCoreTranslator();
  const canSwitchBack = organizationName !== null && switchBack !== null;
  switch (reason) {
    case "send-refused":
      return t("session.otherOrganization.notSent");
    case "save-refused":
      return canSwitchBack
        ? t("session.otherOrganization.unsavedUntilSwitchBack", {
            organization: organizationName,
          })
        : t("session.otherOrganization.unsaved");
    case "elsewhere":
      return canSwitchBack
        ? t("session.otherOrganization.stillShown", {
            organization: organizationName,
          })
        : undefined;
    default:
      reason satisfies never;
      return panic(`Unhandled hold: ${String(reason)}`);
  }
};

const raise = (shown: PageHeldNotice) => {
  const t = getCoreTranslator();
  if (shown.reason === "company-sign-in") {
    pageNotices.setState({
      heldBusy: false,
      held: {
        compact: true,
        title: t("session.otherOrganization.title"),
        description:
          shown.organizationName === null
            ? t("session.otherOrganization.signInToSaveUnnamed")
            : t("session.otherOrganization.signInToSave", {
                organization: shown.organizationName,
              }),

        action: {
          label: t("session.signIn"),
          onClick: () => {
            shown.signIn();
            pageNotices.setState({ heldBusy: false });
          },
        },
      },
    });
    return;
  }
  if (shown.reason === "no-organization") {
    pageNotices.setState({
      // The person is signed in: an empty page may have said otherwise.
      expired: null,
      held: {
        title: t("session.noOrganization.title"),
        description: t("session.noOrganization.description"),
        action: {
          label: getTranslator()("onboarding.continue"),
          onClick: shown.goOn,
        },
      },
    });
    return;
  }
  const { continueInOther, switchBack } = shown;
  const other =
    continueInOther === null
      ? null
      : {
          label: t("session.otherOrganization.continueIn", {
            organization: continueInOther.organizationName,
          }),
          name: continueInOther.organizationName,
          onClick: continueInOther.open,
        };
  const back =
    switchBack === null
      ? null
      : {
          label: t("session.otherOrganization.switchBack"),
          onClick: switchBack,
        };
  const action = back ?? other;
  pageNotices.setState({
    held: {
      title: t("session.otherOrganization.title"),
      description: descriptionOf(shown),
      compact: shown.organizationName !== null && back !== null,
      action:
        action === null
          ? undefined
          : {
              ...action,
              ...(back !== null && other !== null
                ? { alternative: other }
                : {}),
            },
    },
  });
};

/** Shows the notice of a held page and keeps it for its next refused save. */
export const showPageHeldNotice = (next: PageHeldNotice): void => {
  // The list can finish refreshing after the server refused a switch. It
  // can name the organizations, but cannot make switching available again.
  if (
    notice?.reason === "company-sign-in" &&
    (next.reason === "elsewhere" ||
      next.reason === "save-refused" ||
      next.reason === "send-refused")
  ) {
    raise(notice);
    return;
  }
  notice =
    returnRefused &&
    next.reason !== "no-organization" &&
    next.reason !== "company-sign-in"
      ? { ...next, switchBack: null }
      : next;
  raise(notice);
};

/** Takes the notice off the screen; the next refused save shows it again. */
export const hidePageHeldNotice = (): void => {
  pageNotices.setState({ held: null, heldBusy: false });
};

/** Shows the notice of a page that is still held again. */
export const reshowPageHeldNotice = (): void => {
  pageNotices.setState({ heldBusy: false });
  if (notice !== null) {
    raise(notice);
  }
};

export const refusePageSwitchBack = (): void => {
  returnRefused = true;
  if (
    notice !== null &&
    notice.reason !== "no-organization" &&
    notice.reason !== "company-sign-in"
  ) {
    notice = { ...notice, switchBack: null };
  }
  reshowPageHeldNotice();
};

/** The page is no longer held. */
export const endPageHeldNotice = (): void => {
  returnRefused = false;
  notice = null;
  hidePageHeldNotice();
};

/**
 * Shows the one notice for every request a held page has refused and answers
 * whether it did, so the caller drops its own message. The page is left alone:
 * nothing is saved by itself.
 */
export const notifyPageHeld = (error: unknown): boolean => {
  if (notice === null || !APIError.is(error) || !isPageRefusal(error)) {
    return false;
  }
  raise(notice);
  return true;
};
