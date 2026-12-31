import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import type { NotificationKind } from "@stll/api-contract/notifications";
import { Button, buttonVariants } from "@stll/ui/button";
import { OutcomeScreen } from "@stll/ui/outcome-screen";
import { cn } from "@stll/ui/utils";

import { emailUnsubscribe } from "@/lib/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { NOTIFICATION_KIND_LABELS } from "@/lib/notifications/notification-kind-labels.logic";
import { notificationPreferencesKeys } from "@/lib/notifications/notification-preferences-keys";
import { pageTitleLiteral } from "@/lib/page-title";
import { resourceMutation } from "@/lib/workspace-realtime";

import {
  unsubscribeFailure,
  unsubscribeTokenFromHash,
} from "./-unsubscribe.logic";
import { UnsubscribeQuestion } from "./-unsubscribe.pending";

type UnsubscribeScope = "kind" | "all";

type UnsubscribeOutcome =
  | {
      status: "unsubscribed";
      /** Null for a retired kind, which has no name to show. */
      kind: NotificationKind | null;
      scope: UnsubscribeScope;
    }
  | { status: "expired" }
  | { status: "invalid" };

/**
 * The page an email's unsubscribe link opens. The token rides in the URL
 * fragment; nothing changes until the reader chooses, so a mail scanner
 * that opens the link turns nothing off.
 */
export function UnsubscribePage() {
  const token = useLocation({
    select: (location) => unsubscribeTokenFromHash(location.hash),
  });
  // Keyed by the link: another link opened in this tab asks again and never
  // shows the previous link's result.
  return <UnsubscribeQuestionForLink key={token ?? ""} token={token} />;
}

const UnsubscribeQuestionForLink = ({ token }: { token: string | null }) => {
  const t = useTranslations("emailUnsubscribe");
  const rootT = useTranslations();
  const queryClient = useQueryClient();
  const unsubscribe = useMutation({
    mutationFn: resourceMutation({
      mutation: "unsubscribeFromEmail",
      queryClient,
      scope: { type: "public-token" },
      mutationFn: async ({
        linkToken,
        scope,
      }: {
        linkToken: string;
        scope: UnsubscribeScope;
      }) => await emailUnsubscribe.open(linkToken, scope),
    }),
    onSuccess: async () => {
      // A signed-in tab shows the change on the settings page at once.
      await queryClient.invalidateQueries({
        queryKey: notificationPreferencesKeys.all(),
      });
    },
    onError: (error) => {
      if (unsubscribeFailure(error) === "retry") {
        notifyUserError(error, rootT("errors.actionFailed"));
      }
    },
  });

  const outcome: UnsubscribeOutcome | null =
    token === null ||
    (unsubscribe.isError && unsubscribeFailure(unsubscribe.error) === "invalid")
      ? { status: "invalid" }
      : (unsubscribe.data ?? null);

  if (outcome !== null) {
    return <UnsubscribeOutcomeScreen outcome={outcome} />;
  }
  const turnOff = (scope: UnsubscribeScope) => {
    if (token !== null) {
      unsubscribe.mutate({ linkToken: token, scope });
    }
  };
  return (
    <UnsubscribeQuestion
      title={t("confirmTitle")}
      description={t("confirmBody")}
      primaryAction={
        <Button
          className="w-full"
          disabled={unsubscribe.isPending}
          disabledReason={rootT("common.saving")}
          onClick={() => {
            turnOff("kind");
          }}
          size="lg"
        >
          {t("confirmAction")}
        </Button>
      }
      secondaryAction={
        <Button
          disabled={unsubscribe.isPending}
          disabledReason={rootT("common.saving")}
          onClick={() => {
            turnOff("all");
          }}
          variant="ghost"
        >
          {t("confirmAllAction")}
        </Button>
      }
      settingsLink={
        <Link
          className={cn(buttonVariants({ variant: "ghost" }))}
          to="/settings/account/notifications"
        >
          {rootT("capabilityActions.openSettings")}
        </Link>
      }
    />
  );
};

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
  }[outcome.status];
  const description = (() => {
    if (outcome.status !== "unsubscribed") {
      return t("emailUnsubscribe.changeInSettings");
    }
    if (outcome.scope === "all") {
      return t("emailUnsubscribe.doneAllBody");
    }
    return outcome.kind === null
      ? t("emailUnsubscribe.changeInSettings")
      : t("emailUnsubscribe.doneKindBody", {
          kind: t(NOTIFICATION_KIND_LABELS[outcome.kind].title),
        });
  })();
  return (
    <OutcomeScreen
      actions={
        <Link
          className={cn(buttonVariants({ variant: "outline" }))}
          to="/settings/account/notifications"
        >
          {t("capabilityActions.openSettings")}
        </Link>
      }
      description={description}
      documentTitle={pageTitleLiteral(title)}
      surface="embedded"
      title={title}
      tone={outcome.status === "unsubscribed" ? "success" : "error"}
    />
  );
};
