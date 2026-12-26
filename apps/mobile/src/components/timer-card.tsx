import { useState, useTransition } from "react";

import { Result } from "better-result";
import { Alert, StyleSheet, View } from "react-native";
import { useTimeZone, useTranslations } from "use-intl";

import { clockOf, elapsedSeconds } from "@stll/api-contract/timer-activity";
import { Button } from "@stll/ui/button";
import { Text } from "@stll/ui/text";

import { writeFailure, WriteFailureNotice } from "@/components/write-failure";
import type { WriteFailure } from "@/components/write-failure";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import type { ApiError } from "@/state/api-request";
import { discardTimer, saveTimer, toggleTimer } from "@/state/timers";
import type { Timer } from "@/state/timers";

// Every digit the same width, so a ticking clock does not shift.
const CLOCK_STYLE = StyleSheet.create({
  clock: { fontVariant: ["tabular-nums"] },
}).clock;

/**
 * One timer: its clock, counting while it runs, what it is for and its
 * matter, and what can be done with it: pause or resume, save it as a draft
 * time entry, or discard it. The screen loads afresh after each.
 */
export const TimerCard = ({
  matterName,
  now,
  onChanged,
  source,
  timer,
}: {
  matterName: string | undefined;
  now: number;
  onChanged: () => void;
  source: AccessTokenSource;
  timer: Timer;
}) => {
  const t = useTranslations("timers");
  const common = useTranslations("common");
  const words = useTranslations("timerActivity");
  const tMatter = useTranslations("matterInfo");
  const timeZone = useTimeZone() ?? "UTC";
  const { end } = useSession();
  const [failure, setFailure] = useState<WriteFailure | null>(null);
  const [busy, startBusy] = useTransition();
  const running = timer.state === "running";

  const act = (change: () => Promise<Result<unknown, ApiError>>) => {
    startBusy(async () => {
      setFailure(null);
      const changed = await change();
      if (Result.isOk(changed)) {
        onChanged();
        return;
      }
      if (changed.error._tag === "SignedOutError") {
        end(source);
        return;
      }
      setFailure(writeFailure(changed.error));
    });
  };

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
    <View className="border-border bg-card gap-3 rounded-xl border p-4">
      <View className="gap-0.5">
        <Text
          accessibilityLabel={words(running ? "running" : "paused")}
          className={running ? "" : "text-muted-foreground"}
          style={CLOCK_STYLE}
          variant="title"
        >
          {clockOf(elapsedSeconds(timer, now))}
        </Text>
        <Text numberOfLines={2} variant="rowTitle">
          {timer.description === null ||
          timer.description === undefined ||
          timer.description === ""
            ? words("noDescription")
            : timer.description}
        </Text>
        <Text numberOfLines={1} variant="caption">
          {[
            matterName ?? words("noMatter"),
            words(running ? "running" : "paused"),
          ].join(" · ")}
        </Text>
      </View>
      <View className="flex-row gap-2">
        <Button
          className="flex-1"
          disabled={busy}
          onPress={() => {
            act(async () => await toggleTimer({ fetch, source, timer }));
          }}
          variant="outline"
        >
          {words(running ? "pause" : "resume")}
        </Button>
        <Button
          className="flex-1"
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
      <Button
        disabled={busy}
        onPress={askToDiscard}
        size="sm"
        variant="destructive-ghost"
      >
        {t("discard")}
      </Button>
      <WriteFailureNotice failure={failure} message={t("changeFailed")} />
    </View>
  );
};
