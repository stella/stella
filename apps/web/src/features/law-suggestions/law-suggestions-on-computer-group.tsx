import { useRef } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { lawSuggestionSwitchNote } from "@stll/api-contract/law-suggestion-computer";
import { ItemRow, RowsSection, type RowState, ToggleRow } from "@stll/ui/rows";
import { RowsSkeleton } from "@stll/ui/rows-shell";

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
  const group = useRef<HTMLDivElement>(null);
  const stopPressed = useFocusAfterRow({
    // The switch takes the focus only once the change is through.
    shown: stored?.running === "running" || mutation.isPending,
    findNext: () =>
      group.current?.querySelector<HTMLElement>('[role="switch"]'),
  });
  const title = t("lawSuggestionsOnComputer.title");
  const description = t("lawSuggestionsOnComputer.description");

  const noteText = (
    note: ReturnType<typeof lawSuggestionSwitchNote>,
  ): string | undefined => {
    switch (note) {
      case "organization_off":
        return t("chat.localRun.stateOrganizationOff");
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
        <RowsSection>
          <RowsSkeleton
            title={title}
            description={description}
            control="toggle"
          />
        </RowsSection>
      );
    case "empty":
      return null;
    case "error":
      return (
        <RowsSection>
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
        </RowsSection>
      );
    case "items": {
      const state = view.items;
      if (state === null) {
        return null;
      }
      const agreed = state.answer === "agreed";
      const note = noteText(
        lawSuggestionSwitchNote({
          agents,
          organization: state.organization,
          answer: state.answer,
          pausedUntil: pauseOver ? null : pausedUntil,
        }),
      );
      const settled: RowState =
        !agreed && note !== undefined
          ? { type: "disabled", reason: note }
          : { type: "ready" };
      return (
        <div className="contents" ref={group}>
          <RowsSection footnote={agreed ? note : undefined}>
            <ToggleRow
              title={title}
              description={description}
              checked={agreed}
              state={mutation.isPending ? { type: "pending" } : settled}
              onChange={(checked) =>
                mutation.mutate(
                  checked
                    ? { type: "agree", revision: state.revision }
                    : { type: "decline" },
                )
              }
            />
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
          </RowsSection>
        </div>
      );
    }
    default:
      view satisfies never;
      return panic("Unhandled law suggestion query view");
  }
};
