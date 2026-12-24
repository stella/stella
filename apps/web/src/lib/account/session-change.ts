import { panic, Result } from "better-result";

import { leaveOpenWork } from "@/hooks/settle-open-work";
import type { SettledWork } from "@/hooks/settle-open-work";
import { hideSessionDocument } from "@/lib/account/session-document";
import {
  SESSION_CHANGE,
  signalSessionChange,
} from "@/lib/account/session-signal";
import type { SessionChange } from "@/lib/account/session-signal";
import {
  forgetUserStorage,
  releaseUserStorage,
} from "@/lib/account/user-scoped-storage";

// The requests that take the page away from the person who works on it. Each
// one needs the answer `settleBeforeSessionChange` gives for the open work.

const loadAuthClient = async () =>
  (await import("@/lib/auth-client")).authClient;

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
  const authClient = await loadAuthClient();
  return await authClient.organization.setActive({ organizationId });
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
  const result = await loadAuthClient()
    .then(async (authClient) => {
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
    left.endPage();
    hideSessionDocument();
  }
  return result;
};

/** Ends the session of an account that was just deleted. Open work has nothing
 *  left to be saved to, so nothing is asked. */
export const endDeletedAccountSession = async (deletedUserId: string) => {
  await leaveOpenWork(async (left) => {
    const signedOut = await Result.tryPromise(
      async () => await (await loadAuthClient()).signOut(),
    );
    if (Result.isError(signedOut)) {
      // Expected: the server may already have ended the session with the
      // account. The page leaves for sign-in either way.
    }
    forgetUserStorage(deletedUserId);
    signalSessionChange(SESSION_CHANGE.signedOut);
    left.endPage();
    hideSessionDocument();
  });
};
