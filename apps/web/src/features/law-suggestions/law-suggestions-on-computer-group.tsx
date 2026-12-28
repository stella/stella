import { useRef } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { lawSuggestionSwitchNote } from "@stll/api-contract/law-suggestion-computer";
import { DottedDetail } from "@stll/ui/dotted-detail";
import { LockIcon } from "@stll/ui/icons";
import { ItemRow } from "@stll/ui/rows";
import { RowsSkeleton } from "@stll/ui/rows-shell";
import { SettingsRow } from "@stll/ui/settings";
import { Switch } from "@stll/ui/switch";

import { useTimePassed } from "@/hooks/use-time-passed";
import { detached } from "@/lib/detached";
import { useQueryViewError } from "@/lib/use-query-view";

import {
  useChangeLawSuggestionComputer,
  useLawSuggestionComputer,
} from "./law-suggestion-computer-query";
import { useComputerAgents } from "./use-computer-agents";
import { useFocusAfterRow } from "./use-focus-after-row";

/**
 * The member's own switch: their computer writes law change suggestions. It
 * shows whatever the organization chose, and while something is in the way it
 * can only be turned off.
 */
export const LawSuggestionsOnComputerGroup = () => {
  const t = useTranslations();
  const view = useLawSuggestionComputer();
  const mutation = useChangeLawSuggestionComputer();
  useQueryViewError(view, "LawSuggestionsOnComputerGroup:query");
  const stored = view.type === "items" ? view.items : null;
  const agents = useComputerAgents(stored);
  const pausedUntil = stored?.pausedUntil ?? null;
  // No event says that a pause is over.
  const pauseOver = useTimePassed(
    pausedUntil === null ? undefined : new Date(pausedUntil),
  );
  const switchRef = useRef<HTMLButtonElement>(null);
  const stopPressed = useFocusAfterRow({
    // The switch takes the focus only once the change is through.
    shown: stored?.running === "running" || mutation.isPending,
    findNext: () => switchRef.current,
  });
  const title = t("lawSuggestionsOnComputer.title");
  const description = t("lawSuggestionsOnComputer.description");

  const noteText = (
    note: ReturnType<typeof lawSuggestionSwitchNote>,
  ): string | undefined => {
    switch (note) {
      case "organization_off":
        return t("settings.connections.organizationLock");
      case "agents_off":
        return t("settings.account.betaRequiresFeatures", {
          features: t("settings.account.betaLocalAgents"),
        });
      case "stopped":
        return t("lawSuggestionsOnComputer.stopped");
      case null:
        return undefined;
      default:
        note satisfies never;
        return panic("Unknown law suggestion note");
    }
  };

  switch (view.type) {
    case "pending":
      return (
        <RowsSkeleton
          title={title}
          description={description}
          control="toggle"
        />
      );
    case "empty":
      return null;
    case "error":
      return (
        <ItemRow
          title={title}
          description={description}
          state={{
            type: "error",
            message: t("common.loadFailed"),
            recovery: {
              label: t("common.retry"),
              onRecover: () =>
                detached(view.retry(), "law-suggestions-on-computer.retry"),
            },
          }}
        />
      );
    case "items": {
      const state = view.items;
      if (state === null) {
        return null;
      }
      const agreed = state.answer === "agreed";
      const reason = lawSuggestionSwitchNote({
        agents,
        organization: state.organization,
        answer: state.answer,
        pausedUntil: pauseOver ? null : pausedUntil,
      });
      const note = noteText(reason);
      const locked = reason === "organization_off";
      // Even if the firm has paused the feature, the person may still withdraw consent.
      return (
        <>
          <SettingsRow
            title={
              <DottedDetail title={title} detail={description}>
                {title}
              </DottedDetail>
            }
            description={
              locked ? (
                <span className="inline-flex items-center gap-1">
                  <LockIcon aria-hidden="true" className="size-3.5" />
                  {note}
                </span>
              ) : (
                note
              )
            }
          >
            {(!locked || agreed) && (
              <Switch
                ref={switchRef}
                aria-label={title}
                checked={agreed}
                disabled={mutation.isPending || (!agreed && note !== undefined)}
                disabledReason={mutation.isPending ? undefined : note}
                onCheckedChange={(checked) =>
                  mutation.mutate(
                    checked
                      ? { type: "agree", revision: state.revision }
                      : { type: "decline" },
                  )
                }
              />
            )}
          </SettingsRow>
          {state.running === "running" && (
            <ItemRow
              title={t("lawSuggestionsOnComputer.running")}
              state={mutation.isPending ? { type: "pending" } : undefined}
              actions={[
                {
                  kind: "button",
                  label: t("chat.stopResponse"),
                  onPress: () => {
                    stopPressed.note();
                    mutation.mutate(
                      { type: "stop" },
                      { onError: stopPressed.forget },
                    );
                  },
                },
              ]}
            />
          )}
        </>
      );
    }
    default:
      view satisfies never;
      return panic("Unhandled law suggestion query view");
  }
};
