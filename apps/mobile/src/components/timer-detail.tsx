import { Alert, StyleSheet, View } from "react-native";
import { useTimeZone, useTranslations } from "use-intl";

import { clockOf, elapsedSeconds } from "@stll/api-contract/timer-activity";
import { Button } from "@stll/ui/button";
import { Text } from "@stll/ui/text";

import { useCan } from "@/components/role";
import type { TimerChange } from "@/components/use-timer-change";
import { writeFailure, WriteFailureNotice } from "@/components/write-failure";
import type { AccessTokenSource } from "@/connection/session";
import { discardTimer, saveTimer, toggleTimer } from "@/state/timers";
import type { Timer } from "@/state/timers";

// Every digit the same width, so a ticking clock does not shift.
const CLOCK_STYLE = StyleSheet.create({
  clock: { fontVariant: ["tabular-nums"] },
}).clock;

/**
 * One timer in full: its clock, counting while it runs, what it is for and
 * its matter, and what can be done with it: save it as a draft time entry,
 * pause or resume it, or discard it, which asks first and only a role that
 * may delete time is offered.
 */
export const TimerDetail = ({
  change: { act, busy, failure },
  matterName,
  now,
  source,
  timer,
}: {
  change: TimerChange;
  matterName: string | undefined;
  now: number;
  source: AccessTokenSource;
  timer: Timer;
}) => {
  const t = useTranslations("timers");
  const common = useTranslations("common");
  const words = useTranslations("timerActivity");
  const tMatter = useTranslations("matterInfo");
  const timeZone = useTimeZone() ?? "UTC";
  const canDiscard = useCan({ timeEntry: ["delete"] });
  const running = timer.state === "running";

  const askToDiscard = () => {
    Alert.alert(t("discardTitle"), t("discardMessage"), [
      { style: "cancel", text: tMatter("cancel") },
      {
        onPress: () => {
          act(async () => await discardTimer({ fetch, source, timer }));
        },
        style: "destructive",
        text: t("discard"),
      },
    ]);
  };

  return (
    <View className="gap-4 px-1 py-3">
      <View className="gap-1">
        <Text
          accessibilityLabel={words(running ? "running" : "paused")}
          className={running ? "" : "text-muted-foreground"}
          style={CLOCK_STYLE}
          variant="title"
        >
          {clockOf(elapsedSeconds(timer, now))}
        </Text>
        <Text variant="rowTitle">
          {timer.description || words("noDescription")}
        </Text>
        <Text variant="caption">{matterName ?? words("noMatter")}</Text>
      </View>
      <View className="flex-row flex-wrap items-center justify-end gap-2">
        {canDiscard ? (
          <Button
            disabled={busy}
            onPress={askToDiscard}
            variant="destructive-ghost"
          >
            {t("discard")}
          </Button>
        ) : null}
        <Button
          disabled={busy}
          onPress={() => {
            act(async () => await toggleTimer({ fetch, source, timer }));
          }}
          variant="outline"
        >
          {words(running ? "pause" : "resume")}
        </Button>
        <Button
          disabled={busy}
          onPress={() => {
            act(
              async () => await saveTimer({ fetch, source, timeZone, timer }),
            );
          }}
        >
          {common("save")}
        </Button>
      </View>
      <WriteFailureNotice
        failure={failure === null ? null : writeFailure(failure)}
        message={t("changeFailed")}
      />
    </View>
  );
};
