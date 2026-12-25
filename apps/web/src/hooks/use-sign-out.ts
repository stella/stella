import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import {
  leaveOpenWork,
  settleBeforeSessionChange,
} from "@/hooks/settle-open-work";
import type { SettledWork } from "@/hooks/settle-open-work";
import { signOutAndRelease } from "@/lib/account/session-change";
import { useAnalytics } from "@/lib/analytics/provider";
import { rootKeys } from "@/lib/auth-query-options";
import { toAuthClientError } from "@/lib/errors/auth";
import { notifyUserError } from "@/lib/errors/user-toast";

const useSignOutAfter = (settle: typeof settleBeforeSessionChange) => {
  const analytics = useAnalytics();
  const routeLocation = useLocation();
  const navigate = useNavigate();
  const t = useTranslations();
  const queryClient = useQueryClient();

  const signOut = async (left: SettledWork) => {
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
    mutationFn: async () => await settle(signOut),
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useSignOut:failure",
        scope: { type: "handler", handlerId: "useSignOut:failure" },
      });
    },
  });
};

export const useSignOut = () =>
  useSignOutAfter(
    async (change) => await settleBeforeSessionChange(change, "sign-out"),
  );

/** For a page the server no longer answers: the session is over already. */
export const useEndedSessionSignOut = () => useSignOutAfter(leaveOpenWork);
