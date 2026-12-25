import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import type { SettledWork } from "@/hooks/settle-open-work";
import { useAnalytics } from "@/lib/analytics/provider";
import { rootKeys } from "@/lib/auth-query-options";
import { toAuthClientError } from "@/lib/errors/auth";
import { notifyUserError } from "@/lib/errors/user-toast";

type SignOutOf =
  /** Open work is saved or asked about first. */
  | "open-session"
  /** A page the server no longer answers: the session is over already. */
  | "ended-session";

const useSignOutOf = (session: SignOutOf) => {
  const analytics = useAnalytics();
  const routeLocation = useLocation();
  const navigate = useNavigate();
  const t = useTranslations();
  const queryClient = useQueryClient();

  const signOut = async (left: SettledWork) => {
    const { signOutAndRelease } = await import("@/lib/account/session-change");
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
      search: { redirectTo: routeLocation.pathname },
      reloadDocument: true,
    });
  };

  return useMutation({
    mutationFn: async () => {
      const { leaveOpenWork, settleBeforeSessionChange } =
        await import("@/hooks/settle-open-work");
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

export const useSignOut = () => useSignOutOf("open-session");

export const useEndedSessionSignOut = () => useSignOutOf("ended-session");
