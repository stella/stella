import { panic, Result } from "better-result";

import { WEB_ROOT_SIGNED_IN_PATH } from "@stll/api-contract/web-root";
import { stellaToast } from "@stll/ui/toast";

import {
  leaveOpenWork,
  prepareSignIn,
  settleBeforeSessionChange,
} from "@/hooks/settle-open-work";
import type { SettledWork } from "@/hooks/settle-open-work";
import { getTranslator } from "@/i18n/translator";
import { confirmInNextDocument } from "@/lib/account/next-document-notice";
import type { OrganizationDeparture } from "@/lib/account/next-document-notice";
import { leaveHeldPage, openNextDocument } from "@/lib/account/page-document";
import { forgetFrameHints } from "@/lib/account/presentation-prefs/frame-hints";
import { endSessionPage } from "@/lib/account/session-document";
import {
  SESSION_CHANGE,
  signalSessionChange,
} from "@/lib/account/session-signal";
import type { SessionChange } from "@/lib/account/session-signal";
import {
  forgetUserStorage,
  releaseUserStorage,
} from "@/lib/account/user-scoped-storage";
import { detached } from "@/lib/detached";
import { toAuthClientError } from "@/lib/errors/auth";
import { openAnotherSignIn } from "@/lib/errors/session-expired";

const SIGN_IN_AFTER_SAVE = "sign-in-after-save";

export const signInAfterSaving = (destination: string) => {
  const prepare = async () => {
    const result = await prepareSignIn(() => openAnotherSignIn(destination));
    if (result === "opened" || result === "stay") {
      stellaToast.close(SIGN_IN_AFTER_SAVE);
      return;
    }
    const t = getTranslator();
    stellaToast.add({
      id: SIGN_IN_AFTER_SAVE,
      type: result === "saved" ? "success" : "warning",
      title:
        result === "saved"
          ? t("common.saved")
          : t("session.otherOrganization.unsaved"),
      timeout: 0,
      action: {
        label:
          result === "saved"
            ? t("auth.sso.signInAnotherWay")
            : t("common.retry"),
        onClick: () => signInAfterSaving(destination),
      },
    });
  };
  detached(prepare(), "session-change.sign-in");
};

// The requests that take the page away from the person who works on it. Each
// one needs the answer `settleBeforeSessionChange` gives for the open work.

/** Named itself, not the root that sends on to it: the document then starts
 *  the session read and its modules from its head. */
export const MEMBER_HOME = WEB_ROOT_SIGNED_IN_PATH;

const assertSettled = (left: SettledWork) => {
  if (!left.isCurrent()) {
    panic("The open work was settled for another session change");
  }
};

export const changeActiveOrganization = async (
  left: SettledWork,
  organizationId: string,
) => {
  assertSettled(left);
  const { authClient } = await import("@/lib/auth-client");
  const answer = await authClient.organization.setActive({ organizationId });
  if (!answer.error) {
    await forgetFrameHints();
  }
  return answer;
};

type OpenOrganizationOptions = {
  left: SettledWork;
  organizationId: string;
  /** Where its page starts, asked for once the organization is open. */
  href: () => string;
};

/** Opens another organization and its page, which is a new document. */
export const openOrganization = async ({
  left,
  organizationId,
  href,
}: OpenOrganizationOptions): Promise<
  Result<void, ReturnType<typeof toAuthClientError>>
> => {
  const { error } = await changeActiveOrganization(left, organizationId);
  if (error) {
    return Result.err(toAuthClientError(error));
  }
  signalSessionChange(SESSION_CHANGE.updated);
  left.endPage();
  await openNextDocument(href());
  return Result.ok();
};

/** Opens the organization of a held page again. The page stays, and with it
 *  the open work, so nothing is asked. */
export const reopenPageOrganization = async (
  organizationId: string,
): Promise<Result<void, ReturnType<typeof toAuthClientError>>> => {
  const { authClient } = await import("@/lib/auth-client");
  const { error } = await authClient.organization.setActive({ organizationId });
  return error ? Result.err(toAuthClientError(error)) : Result.ok();
};

/** Goes on from a held page to the organization the browser has open, unless
 *  the person stays with the open work. */
export const continueInOpenOrganization = async () =>
  await settleBeforeSessionChange(async (left) => {
    left.endPage();
    await openNextDocument(MEMBER_HOME);
  }, "held-page");

/** Leaves a held page for the one the person has chosen, which the navigation
 *  loads, unless the person stays with the open work. */
export const leaveHeldPageWithWork = async () =>
  await settleBeforeSessionChange(async (left) => {
    left.endPage();
    leaveHeldPage();
    await Promise.resolve();
  }, "held-page");

/** Leaves the page of an organization the person has just left or deleted.
 *  Open work has nothing left to be saved to, so nothing is asked. */
export const leaveOrganizationPage = async (
  departure: OrganizationDeparture,
) => {
  await leaveOpenWork(async (left) => {
    signalSessionChange(SESSION_CHANGE.updated);
    confirmInNextDocument(departure);
    left.endPage();
    await forgetFrameHints();
    await openNextDocument(MEMBER_HOME);
  });
};

/**
 * Signs out. Whatever the server answers, this browser keeps nothing of the
 * user and the other tabs are told. Only a server that answers that it did not
 * end the session leaves them signed in; without an answer they leave too.
 */
export const signOutAndRelease = async (
  left: SettledWork,
  areas?: Parameters<typeof releaseUserStorage>[0],
) => {
  assertSettled(left);
  let change: SessionChange = SESSION_CHANGE.signedOut;
  const result = await import("@/lib/auth-client")
    .then(async ({ authClient }) => {
      const answer = await authClient.signOut();
      if (answer.error) {
        change = SESSION_CHANGE.updated;
      }
      return answer;
    })
    .finally(() => {
      releaseUserStorage(areas);
      signalSessionChange(change);
    });
  if (!result.error) {
    endSessionPage();
  }
  return result;
};

/** Ends the session of an account that was just deleted. Open work has nothing
 *  left to be saved to, so nothing is asked. */
export const endDeletedAccountSession = async (deletedUserId: string) => {
  await leaveOpenWork(async () => {
    const signedOut = await Result.tryPromise(async () => {
      const { authClient } = await import("@/lib/auth-client");
      return await authClient.signOut();
    });
    if (Result.isError(signedOut)) {
      // Expected: the server may already have ended the session with the
      // account. The page leaves for sign-in either way.
    }
    forgetUserStorage(deletedUserId);
    signalSessionChange(SESSION_CHANGE.signedOut);
    endSessionPage();
  });
};
