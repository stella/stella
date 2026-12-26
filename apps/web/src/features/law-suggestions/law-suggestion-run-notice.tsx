import { useTranslations } from "use-intl";

import { CHAT_TURN_ON_COMPUTER } from "@stll/api-contract/organization-ai-availability";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { stellaToast } from "@stll/ui/toast";

import { useChromeQuery } from "@/hooks/use-chrome-query";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { useMemberComputer } from "@/lib/organization/feature-access/capability-actions";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

import {
  lawSuggestionComputerOptions,
  useChangeLawSuggestionComputer,
} from "./law-suggestion-computer-query";

/**
 * Tells the member, wherever they are, that their computer writes a law
 * change suggestion now, with the way to stop it. Mounted once in the app
 * shell, whose user stream says when a suggestion begins or ends.
 */
export const LawSuggestionRunNotice = () => {
  const t = useTranslations();
  const user = useAuthenticatedUser();
  const caller = { userId: user.id, organizationId: user.activeOrganizationId };
  const computer = useMemberComputer();
  const options = lawSuggestionComputerOptions(caller);
  // What was read last, without asking.
  const known = queryView(useChromeQuery({ ...options, enabled: false }));
  const view = queryView(
    useChromeQuery({
      ...options,
      // Nothing begins on a computer that takes no work, so nothing is asked.
      // What was running when it stopped taking work is followed to its end.
      enabled:
        (known.type === "items" && known.items?.running === "running") ||
        (computer !== undefined && CHAT_TURN_ON_COMPUTER[computer] === "taken"),
    }),
  );
  useQueryViewError(view, "LawSuggestionRunNotice:query");
  const change = useChangeLawSuggestionComputer();
  const stop = useLatestCallback(() => change.mutate({ type: "stop" }));

  const running = view.type === "items" && view.items?.running === "running";
  const title = t("lawSuggestionsOnComputer.running");
  const stopLabel = t("chat.stopResponse");
  // A notice's action works once, so a stop that failed needs a new notice.
  const failedStopAt = change.isError ? change.submittedAt : null;
  useExternalSyncEffect(() => {
    if (!running) {
      return undefined;
    }
    const notice = stellaToast.loading(title, {
      action: { label: stopLabel, onClick: stop, resultReportedInToast: true },
    });
    return () => {
      stellaToast.close(notice);
    };
  }, [failedStopAt, running, stop, stopLabel, title]);
  return null;
};
