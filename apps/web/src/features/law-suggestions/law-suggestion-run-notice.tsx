import { useTranslations } from "use-intl";

import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { stellaToast } from "@stll/ui/toast";

import { useChromeQuery } from "@/hooks/use-chrome-query";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { useLawSuggestionRunSaidAt } from "@/lib/organization/feature-access/capability-actions";
import { queryView } from "@/lib/query-view.logic";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";
import { useQueryViewError } from "@/lib/use-query-view";

import {
  lawSuggestionComputerOptions,
  useChangeLawSuggestionComputer,
} from "./law-suggestion-computer-query";

/**
 * Tells the member, wherever they are, that their computer writes a law
 * change suggestion now, with the way to stop it. Mounted once in the app
 * shell. It asks for nothing of its own on a page where none runs: the user
 * stream reads the state when a suggestion begins or ends, and what every
 * page already knows of AI says whether one ran before the page opened.
 */
export const LawSuggestionRunNotice = () => {
  const t = useTranslations();
  const user = useAuthenticatedUser();
  const caller = { userId: user.id, organizationId: user.activeOrganizationId };
  const saidAt = useLawSuggestionRunSaidAt();
  const options = lawSuggestionComputerOptions(caller);
  // What was read last, without asking.
  const known = useChromeQuery({ ...options, enabled: false });
  const knownView = queryView(known);
  const running =
    knownView.type === "items" && knownView.items?.running === "running";
  // Only what is newer than the last read counts: an older answer may speak
  // of a suggestion that has ended since.
  const saidRunning = saidAt !== null && saidAt > known.dataUpdatedAt;
  const view = queryView(
    useChromeQuery({
      ...options,
      enabled: running || saidRunning,
      staleTime: saidRunning ? 0 : ROUTE_QUERY_STALE_TIME_MS,
    }),
  );
  useQueryViewError(view, "LawSuggestionRunNotice:query");
  const change = useChangeLawSuggestionComputer();
  const stop = useLatestCallback(() => change.mutate({ type: "stop" }));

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
