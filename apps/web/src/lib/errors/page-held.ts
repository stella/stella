import { stellaToast } from "@stll/ui/toast";

import { getCoreTranslator } from "@/i18n/translator";
import { APIError, isPageRefusal } from "@/lib/errors/api";

const PAGE_HELD_TOAST_ID = "page-held";

type PageHeldNotice = {
  /** Null while the page has not read the name of its organization. */
  readonly organizationName: string | null;
  /** Opens the page's organization again; null once that was refused. */
  readonly switchBack: (() => void) | null;
};

/** What the notice says while the page is held; null for any other page. */
let notice: PageHeldNotice | null = null;

const raise = ({ organizationName, switchBack }: PageHeldNotice) => {
  const t = getCoreTranslator();
  stellaToast.add({
    id: PAGE_HELD_TOAST_ID,
    title: t("session.otherOrganization.title"),
    description:
      organizationName === null || switchBack === null
        ? t("session.otherOrganization.unsaved")
        : t("session.otherOrganization.unsavedUntilSwitchBack", {
            organization: organizationName,
          }),
    type: "warning",
    timeout: 0,
    action:
      switchBack === null
        ? undefined
        : {
            label: t("session.otherOrganization.switchBack"),
            onClick: switchBack,
            resultReportedInToast: true,
          },
  });
};

/** Shows the notice of a held page and keeps it for its next refused save. */
export const showPageHeldNotice = (next: PageHeldNotice): void => {
  notice = next;
  raise(next);
};

/** Takes the notice off the screen; the next refused save shows it again. */
export const hidePageHeldNotice = (): void => {
  stellaToast.close(PAGE_HELD_TOAST_ID);
};

/** The page is no longer held. */
export const endPageHeldNotice = (): void => {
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
