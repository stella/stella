import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { Button, buttonVariants } from "@stll/ui/button";
import {
  Frame,
  FrameDescription,
  FrameHeader,
  FramePanel,
  FrameTitle,
} from "@stll/ui/frame";
import { OutcomeScreen } from "@stll/ui/outcome-screen";
import { cn } from "@stll/ui/utils";

import { emailUnsubscribe } from "@/lib/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { pageTitleLiteral } from "@/lib/page-title";
import { resourceMutation } from "@/lib/workspace-realtime";

import {
  unsubscribeFailure,
  unsubscribeTokenFromHash,
} from "./-unsubscribe.logic";
import { UnsubscribeShell } from "./-unsubscribe.pending";

type UnsubscribeOutcome = "unsubscribed" | "expired" | "invalid";

/**
 * The page an email's unsubscribe link opens. The token rides in the URL
 * fragment; nothing changes until the reader confirms, so a mail scanner
 * that opens the link turns nothing off.
 */
export function UnsubscribePage() {
  const t = useTranslations("emailUnsubscribe");
  const rootT = useTranslations();
  const token = useLocation({
    select: (location) => unsubscribeTokenFromHash(location.hash),
  });
  const queryClient = useQueryClient();
  const unsubscribe = useMutation({
    mutationFn: resourceMutation({
      mutation: "unsubscribeFromEmail",
      queryClient,
      scope: { type: "public-token" },
      mutationFn: async (linkToken: string) =>
        await emailUnsubscribe.open(linkToken),
    }),
    onError: (error) => {
      if (unsubscribeFailure(error) === "retry") {
        notifyUserError(error, rootT("errors.actionFailed"));
      }
    },
  });

  const outcome: UnsubscribeOutcome | null =
    token === null ||
    (unsubscribe.isError && unsubscribeFailure(unsubscribe.error) === "invalid")
      ? "invalid"
      : (unsubscribe.data?.status ?? null);

  return (
    <UnsubscribeShell>
      {outcome === null ? (
        <Frame>
          <FrameHeader>
            <FrameTitle>{t("confirmTitle")}</FrameTitle>
            <FrameDescription>{t("confirmBody")}</FrameDescription>
          </FrameHeader>
          <FramePanel className="flex flex-wrap gap-2">
            <Button
              disabled={unsubscribe.isPending}
              disabledReason={rootT("common.saving")}
              onClick={() => {
                if (token !== null) {
                  unsubscribe.mutate(token);
                }
              }}
            >
              {t("confirmAction")}
            </Button>
            <Link
              className={cn(buttonVariants({ variant: "outline" }))}
              to="/settings/account/profile"
            >
              {rootT("capabilityActions.openSettings")}
            </Link>
          </FramePanel>
        </Frame>
      ) : (
        <UnsubscribeOutcomeScreen outcome={outcome} />
      )}
    </UnsubscribeShell>
  );
}

const UnsubscribeOutcomeScreen = ({
  outcome,
}: {
  outcome: UnsubscribeOutcome;
}) => {
  const t = useTranslations();
  const title = {
    unsubscribed: t("emailUnsubscribe.doneTitle"),
    expired: t("emailUnsubscribe.expiredTitle"),
    invalid: t("emailUnsubscribe.invalidTitle"),
  }[outcome];
  return (
    <OutcomeScreen
      actions={
        <Link
          className={cn(buttonVariants({ variant: "outline" }))}
          to="/settings/account/profile"
        >
          {t("capabilityActions.openSettings")}
        </Link>
      }
      description={
        outcome === "unsubscribed"
          ? t("emailUnsubscribe.doneBody")
          : t("emailUnsubscribe.changeInSettings")
      }
      documentTitle={pageTitleLiteral(title)}
      surface="embedded"
      title={title}
      tone={outcome === "unsubscribed" ? "success" : "error"}
    />
  );
};
