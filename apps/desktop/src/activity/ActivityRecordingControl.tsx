import { useFormatter, useTranslations } from "use-intl";

import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import { ChevronDownIcon, PauseIcon, PlayIcon } from "@stll/ui/icons";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@stll/ui/menu";

import { STOP_REASON_KEYS } from "./activity-outages";
import type { ActivityRecordingState } from "./activity-types";

export const ActivityRecordingControl = ({
  onChange,
  state,
}: ActivityRecordingControlProps) => {
  const t = useTranslations("activity");
  const format = useFormatter();
  const { pause, persistence, recordingStatus, stoppedReason } = state;
  if (recordingStatus === "off") {
    return null;
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      {pause?.type === "timed" ? (
        <span className="text-muted-foreground text-xs" role="status">
          {t("resumeAt", {
            time: format.dateTime(
              Temporal.Instant.from(pause.resumeAt).epochMilliseconds,
              {
                hour: "2-digit",
                hourCycle: "h23",
                minute: "2-digit",
              },
            ),
          })}
        </span>
      ) : null}
      {pause?.type === "manual" ? (
        <span className="text-muted-foreground text-xs" role="status">
          {t("pauseNeedsResume", { reason: t(STOP_REASON_KEYS[pause.reason]) })}
        </span>
      ) : null}
      {stoppedReason === null && recordingStatus === "paused" ? (
        <Button
          onClick={() => onChange({ status: "recording" })}
          variant="outline"
        >
          <PlayIcon aria-hidden="true" />
          {t("resume")}
        </Button>
      ) : null}
      {stoppedReason === null && persistence === "encrypted" ? (
        <TimedPauseMenu onChange={onChange} />
      ) : null}
      {stoppedReason === null &&
      persistence === "memoryOnly" &&
      recordingStatus === "recording" ? (
        <Button
          onClick={() => onChange({ status: "paused" })}
          variant="outline"
        >
          <PauseIcon aria-hidden="true" />
          {t("pause")}
        </Button>
      ) : null}
    </div>
  );
};

const PAUSE_DURATIONS = [
  { duration: "fifteenMinutes", minutes: 15 },
  { duration: "thirtyMinutes", minutes: 30 },
  { duration: "sixtyMinutes", minutes: 60 },
] as const;

type RecordingChoice =
  | { status: "recording" }
  | {
      status: "paused";
      duration?: (typeof PAUSE_DURATIONS)[number]["duration"];
    };

type ActivityRecordingControlProps = {
  onChange: (choice: RecordingChoice) => void;
  state: ActivityRecordingState;
};

const TimedPauseMenu = ({
  onChange,
}: Pick<ActivityRecordingControlProps, "onChange">) => {
  const t = useTranslations("activity");
  const format = useFormatter();
  return (
    <Menu>
      <MenuTrigger render={<Button variant="outline" />}>
        <PauseIcon aria-hidden="true" />
        {t("pause")}
        <ChevronDownIcon aria-hidden="true" />
      </MenuTrigger>
      <MenuPopup align="end">
        {PAUSE_DURATIONS.map(({ duration, minutes }) => (
          <MenuItem
            key={duration}
            closeOnClick
            onClick={() => onChange({ duration, status: "paused" })}
          >
            {t("pauseForMinutes", { minutes: format.number(minutes) })}
          </MenuItem>
        ))}
        <MenuItem closeOnClick onClick={() => onChange({ status: "paused" })}>
          {t("pauseIndefinitely")}
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
};
