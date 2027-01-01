import { useSyncExternalStore } from "react";

import { panic } from "better-result";
import { View } from "react-native";
import { Temporal } from "temporal-polyfill/full";
import { useTranslations } from "use-intl";

import { lawSuggestionSwitchNote } from "@stll/api-contract/law-suggestion-computer";
import { Button } from "@stll/ui/button";
import { useMountEffect } from "@stll/ui/effects";

import { useChangeListener } from "@/components/changes";
import { LoadFailedCard } from "@/components/load-failure";
import { SettingsLine } from "@/components/picker-row";
import { SettingSwitch } from "@/components/setting-switch";
import {
  SettingsCard,
  SettingsLabel,
  SettingsNote,
} from "@/components/settings-card";
import { useNow } from "@/components/use-now";
import { writeFailure, WriteFailureNotice } from "@/components/write-failure";
import type {
  LawSuggestionComputerStore,
  LawSuggestionComputerView,
} from "@/state/law-suggestion-computer";

/**
 * The person's own switch: their computer writes law change suggestions.
 * Where the organization turned them off it is left out, unless the person
 * still has it on; while something is in the way it can only be turned off. Read when the settings open, and again whenever
 * the event stream says it changed.
 */
export const LawSuggestionsOnComputerSetting = ({
  store,
}: {
  readonly store: LawSuggestionComputerStore;
}) => {
  const t = useTranslations();
  const view = useSyncExternalStore(store.subscribe, store.read);
  const refresh = () => {
    void store.refresh();
  };
  useMountEffect(refresh);
  useChangeListener(["lawSuggestions"], refresh);

  switch (view.status) {
    case "loading":
    case "absent":
      return null;
    case "failed":
      return (
        <LoadFailedCard
          error={view.error}
          onRetry={() => {
            void store.retry();
          }}
          retryLabel={t("errors.reload")}
          title={t("chat.localRun.output.loadFailed")}
        />
      );
    case "ready":
      return <ReadySetting store={store} view={view} />;
    default:
      view satisfies never;
      return panic("Unknown law suggestion setting state");
  }
};

const ReadySetting = ({
  store,
  view: { refusal, saving, state },
}: {
  readonly store: LawSuggestionComputerStore;
  readonly view: Extract<LawSuggestionComputerView, { status: "ready" }>;
}) => {
  const t = useTranslations();
  const agreed = state.answer === "agreed";
  const { pausedUntil } = state;
  // No event says that a pause is over.
  const now = useNow(pausedUntil !== null);
  const note = lawSuggestionSwitchNote({
    agents: state.agentsOnComputer ?? "unknown",
    organization: state.organization,
    answer: state.answer,
    pausedUntil:
      pausedUntil !== null &&
      Temporal.Instant.from(pausedUntil).epochMilliseconds > now
        ? pausedUntil
        : null,
  });
  if (note === "organization_off" && !agreed) {
    return null;
  }
  const busy = saving === "saving";
  const title = t("lawSuggestionsOnComputer.title");
  return (
    <View className="gap-2">
      <SettingsCard>
        <SettingSwitch
          variant="settings"
          last={state.running !== "running"}
          title={title}
          hint={note === null ? undefined : noteText(note, t)}
          checked={agreed}
          disabled={busy || (!agreed && note !== null)}
          onCheckedChange={(checked) => {
            void store.change(checked ? "agree" : "decline");
          }}
        />
        {state.running === "running" ? (
          <SettingsLine last>
            <SettingsLabel title={t("lawSuggestionsOnComputer.running")} />
            <Button
              disabled={busy}
              onPress={() => {
                void store.change("stop");
              }}
              variant="outline"
            >
              {t("chat.stop")}
            </Button>
          </SettingsLine>
        ) : null}
      </SettingsCard>
      <View className="gap-2 px-4">
        <SettingsNote>{t("lawSuggestionsOnComputer.description")}</SettingsNote>
        <WriteFailureNotice
          failure={refusal === null ? null : writeFailure(refusal)}
          message={t("notifications.preferences.saveFailed")}
        />
      </View>
    </View>
  );
};

const noteText = (
  note: NonNullable<ReturnType<typeof lawSuggestionSwitchNote>>,
  t: ReturnType<typeof useTranslations<never>>,
): string => {
  switch (note) {
    case "organization_off":
      return t("chat.localRun.stateOrganizationOff");
    case "agents_off":
      return t("settings.betaRequiresFeatures", {
        features: t("settings.betaLocalAgents"),
      });
    case "stopped":
      return t("lawSuggestionsOnComputer.stopped");
    default:
      note satisfies never;
      return panic("Unknown law suggestion note");
  }
};
