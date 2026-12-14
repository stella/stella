import { panic } from "better-result";
import { useFormatter, useTranslations } from "use-intl";

import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import { ChevronDownIcon, PauseIcon, PlayIcon } from "@stll/ui/icons";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@stll/ui/menu";

import { STOP_REASON_KEYS } from "./activity-outages";
import { useActivityTime } from "./activity-time";
import type { ActivityRecordingState } from "./activity-types";

/** The Activity window's header control: when a pause ends, then the
 *  actions. Settings shows the same in its recording row. */
export const ActivityRecordingControl = ({
  onChange,
  state,
}: ActivityRecordingControlProps) => {
  const note = useRecordingPauseNote(state);
  if (state.recordingStatus === "off") {
    return null;
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      {note === null ? null : (
        <span className="text-muted-foreground text-xs" role="status">
          {note}
        </span>
      )}
      <ActivityRecordingActions onChange={onChange} state={state} />
    </div>
  );
};

/** How a pause ends, in words: at a time, or only when resumed by hand. */
export const useRecordingPauseNote = ({
  pause,
}: ActivityRecordingState): string | null => {
  const t = useTranslations("activity");
  const { time } = useActivityTime();
  switch (pause?.type) {
    case undefined:
      return null;
    case "timed":
      return t("resumeAt", {
        time: time(Temporal.Instant.from(pause.resumeAt).epochMilliseconds),
      });
    case "manual":
      return t("pauseNeedsResume", {
        reason: t(STOP_REASON_KEYS[pause.reason]),
      });
    default:
      pause satisfies never;
      return panic("Unhandled activity pause");
  }
};

/** Resume and pause, as far as the recording's state allows: nothing while
 *  Activity cannot record. */
export const ActivityRecordingActions = ({
  onChange,
  state: { persistence, recordingStatus, stoppedReason },
}: ActivityRecordingControlProps) => {
  const t = useTranslations("activity");
  if (recordingStatus === "off" || stoppedReason !== null) {
    return null;
  }
  return (
    <>
      {recordingStatus === "paused" ? (
        <Button
          onClick={() => onChange({ status: "recording" })}
          variant="outline"
        >
          <PlayIcon aria-hidden="true" />
          {t("resume")}
        </Button>
      ) : null}
      {persistence === "encrypted" ? (
        <TimedPauseMenu onChange={onChange} />
      ) : null}
      {persistence === "memoryOnly" && recordingStatus === "recording" ? (
        <Button
          onClick={() => onChange({ status: "paused" })}
          variant="outline"
        >
          <PauseIcon aria-hidden="true" />
          {t("pause")}
        </Button>
      ) : null}
    </>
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
