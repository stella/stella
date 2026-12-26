import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import type { SettledWork } from "@/hooks/settle-open-work";
import { useAnalytics } from "@/lib/analytics/provider";
import { rootKeys } from "@/lib/auth-query-options";
import { toAuthClientError } from "@/lib/errors/auth";
import { notifyUserError } from "@/lib/errors/user-toast";
import { returnPathOf } from "@/lib/redirect";

type SignOutOf =
  /** Open work is saved or asked about first. */
  | "open-session"
  /** A page the server no longer answers: the session is over already. */
  | "ended-session";

// The compiler skips a hook that holds an `import()` of its own.
const loadSessionChange = async () =>
  await import("@/lib/account/session-change");
const loadOpenWorkOwner = async () => await import("@/hooks/settle-open-work");

type SignOutOptions = { loadOwner?: typeof loadOpenWorkOwner };

const useSignOutOf = (
  session: SignOutOf,
  { loadOwner = loadOpenWorkOwner }: SignOutOptions = {},
) => {
  const analytics = useAnalytics();
  const routeLocation = useLocation();
  const navigate = useNavigate();
  const t = useTranslations();
  const queryClient = useQueryClient();

  const signOut = async (left: SettledWork) => {
    const { signOutAndRelease } = await loadSessionChange();
    const result = await signOutAndRelease(left);

    if (result.error) {
      // Still signed in: read the session again so this tab keeps the
      // user's storage instead of the visitor's.
      await queryClient.refetchQueries({ queryKey: rootKeys.session });
      notifyUserError(
        toAuthClientError(result.error),
        t("errors.actionFailed"),
      );
      throw toAuthClientError(result.error);
    }

    analytics.reset();

    // The document reload disposes all client state instead of invoking the reset owner.
    await navigate({
      to: "/auth",
      search: { redirectTo: returnPathOf(routeLocation) },
      reloadDocument: true,
    });
  };

  return useMutation({
    mutationFn: async () => {
      // Nobody is signed out unasked: without this module nothing changes.
      const { leaveOpenWork, settleBeforeSessionChange } = await loadOwner();
      return session === "ended-session"
        ? await leaveOpenWork(signOut)
        : await settleBeforeSessionChange(signOut, "sign-out");
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useSignOut:failure",
        scope: { type: "handler", handlerId: "useSignOut:failure" },
      });
    },
  });
};

export const useSignOut = (options?: SignOutOptions) =>
  useSignOutOf("open-session", options);

export const useEndedSessionSignOut = () => useSignOutOf("ended-session");
