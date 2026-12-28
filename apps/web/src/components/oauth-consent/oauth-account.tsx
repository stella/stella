import { useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";

import { settleBeforeSessionChange } from "@/hooks/settle-open-work";
import type { SettledWork } from "@/hooks/settle-open-work";
import { signOutAndRelease } from "@/lib/account/session-change";
import { useAnalytics } from "@/lib/analytics/provider";
import { sessionOptions } from "@/lib/auth-query-options";
import { toAuthClientError } from "@/lib/errors/auth";
import { getOauthAccountSwitchHref } from "@/lib/oauth-provider";

/**
 * Signs the current account out and returns to sign-in with the same signed
 * OAuth request, so the account signed in next resumes that authorization.
 * Every OAuth step that shows the signed-in account switches through here.
 */
export const useOAuthAccountSwitch = () => {
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const leaveAccount = async (
    left: SettledWork,
  ): Promise<Result<void, unknown>> => {
    const outcome = await Result.tryPromise(
      async () => await signOutAndRelease(left),
    );
    // A failed request may still have ended the session; show what the
    // server now holds before the user retries.
    const fail = async (error: unknown) => {
      await queryClient.refetchQueries({ queryKey: sessionOptions.queryKey });
      return Result.err(error);
    };
    if (outcome.isErr()) {
      return await fail(outcome.error);
    }
    if (outcome.value.error) {
      return await fail(toAuthClientError(outcome.value.error));
    }
    analytics.reset();
    window.location.assign(
      getOauthAccountSwitchHref({
        hash: window.location.hash,
        pathname: window.location.pathname,
        search: window.location.search,
      }),
    );
    return Result.ok(undefined);
  };
  return async () => await settleBeforeSessionChange(leaveAccount, "sign-out");
};

/** Whose account a step is about, in the step's quiet line. */
export const SignedInAs = ({ email }: { email: string }) => {
  const t = useTranslations("consent");
  return (
    <>
      {t.rich("signedInAs", {
        accountEmail: email,
        email: (chunks) => <bdi className="break-all">{chunks}</bdi>,
      })}
    </>
  );
};

/** The quiet way out to a different account. */
export const UseAnotherAccount = ({
  disabled,
  onAccountSwitch,
}: {
  disabled: boolean;
  onAccountSwitch: () => void;
}) => {
  const t = useTranslations("consent");
  return (
    <Button
      disabled={disabled}
      disabledReason={t("savingDecision")}
      onClick={onAccountSwitch}
      type="button"
      variant="ghost"
    >
      {t("useAnotherAccount")}
    </Button>
  );
};
