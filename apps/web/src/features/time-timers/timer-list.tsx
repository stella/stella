import type { ReactNode, RefObject } from "react";

import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import {
  type EntityAction,
  EntityActions,
  EntityActionsButton,
} from "@stll/ui/entity-actions";
import { ClockIcon, PauseIcon, PlayIcon, Trash2Icon } from "@stll/ui/icons";
import { MatterIcon, type MatterIdentity } from "@stll/ui/matter-icon";
import { TruncatedText } from "@stll/ui/truncated-text";
import { containedEventHandler } from "@stll/ui/use-contained-handler";
import { cn } from "@stll/ui/utils";

import { TimerElapsed } from "@/features/time-timers/timer-elapsed";
import type { TimeTimer } from "@/features/time-timers/timer.logic";

/** What a person may do with a timer now; `undefined` leaves the action out. */
export type TimerActions = {
  /** Why nothing can run now, such as a command under way. */
  busyReason: string | null;
  /** Why the time cannot be logged yet, though the rest can run. */
  logDisabledReason: string | null;
  onDiscard: ((timer: TimeTimer) => void) | undefined;
  onLog: ((timer: TimeTimer) => void) | undefined;
  onToggle: ((timer: TimeTimer) => void) | undefined;
};

type TimerSubjectProps = {
  timer: TimeTimer;
  matter: MatterIdentity | undefined;
  /** `lead` names the timer the panel is about, `row` one below it. */
  size: "lead" | "row";
};

/** What a timer is for. The matter names one that has no description. */
const TimerSubject = ({ timer, matter, size }: TimerSubjectProps) => {
  const t = useTranslations();
  const isLead = size === "lead";
  const matterName =
    matter === undefined ? null : (
      <span className="flex min-w-0 items-center gap-1.5">
        <MatterIcon
          className={cn("shrink-0", isLead ? "size-4" : "size-3.5")}
          matter={matter}
        />
        <TruncatedText className="min-w-0">
          <BidiText>{matter.name}</BidiText>
        </TruncatedText>
      </span>
    );
  const description = timer.description?.trim() ?? "";
  if (description === "") {
    return (
      <div
        className={cn(
          "min-w-0 flex-1 text-sm",
          isLead && "font-medium",
          matter === undefined && "text-muted-foreground",
        )}
      >
        {matterName ?? t("billing.globalTimer.noDescription")}
      </div>
    );
  }
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <TruncatedText
        className={cn("text-sm", isLead && "font-medium")}
        lines={isLead ? 2 : 1}
        render={<p />}
      >
        <BidiText>{description}</BidiText>
      </TruncatedText>
      {matterName !== null && (
        <div className="text-muted-foreground text-xs">{matterName}</div>
      )}
    </div>
  );
};

/** A timer's subject with its time in the panel's largest figures. */
export const TimerSummary = ({
  timer,
  matter,
}: Pick<TimerSubjectProps, "timer" | "matter">) => (
  <div className="flex items-baseline gap-4">
    <TimerSubject matter={matter} size="lead" timer={timer} />
    <TimerLeadTime timer={timer} />
  </div>
);

export const TimerLeadTime = ({ timer }: { timer: TimeTimer }) => (
  <TimerElapsed
    className={cn(
      "shrink-0 text-xl leading-none tabular-nums",
      timer.state === "paused" && "text-muted-foreground",
    )}
    timer={timer}
  />
);

type TimerProps = {
  actions: TimerActions;
  matter: MatterIdentity | undefined;
  timer: TimeTimer;
};

type LeadTimerProps = TimerProps & {
  /** The main action, which the panel focuses when it opens. */
  mainAction: RefObject<HTMLButtonElement | null>;
};

/** The timer the panel is about, with its actions in full. */
export const LeadTimer = ({
  actions,
  mainAction,
  matter,
  timer,
}: LeadTimerProps) => {
  const t = useTranslations();
  const { busyReason, logDisabledReason, onDiscard, onLog, onToggle } = actions;
  const logReason = busyReason ?? logDisabledReason;
  const isRunning = timer.state === "running";
  return (
    <div className="flex flex-col gap-4">
      <TimerSummary matter={matter} timer={timer} />
      {(onLog ?? onToggle ?? onDiscard) !== undefined && (
        <div className="flex items-center gap-2">
          {onDiscard && (
            <Button
              aria-label={t("billing.globalTimer.discard")}
              // The icon, not its box, stands on the text's edge.
              className="-ms-2"
              disabled={busyReason !== null}
              disabledReason={busyReason}
              onClick={() => onDiscard(timer)}
              size="icon"
              tooltip={t("billing.globalTimer.discard")}
              variant="muted"
            >
              <Trash2Icon />
            </Button>
          )}
          <div className="ms-auto flex items-center gap-2">
            {onToggle && (
              <Button
                disabled={busyReason !== null}
                disabledReason={busyReason}
                onClick={() => onToggle(timer)}
                variant="outline"
              >
                {isRunning ? <PauseIcon /> : <PlayIcon />}
                {t(
                  isRunning
                    ? "billing.globalTimer.pause"
                    : "billing.globalTimer.resume",
                )}
              </Button>
            )}
            {onLog && (
              <Button
                disabled={logReason !== null}
                disabledReason={logReason}
                onClick={containedEventHandler(() => onLog(timer))}
                ref={mainAction}
              >
                {t("common.logTime")}
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

type RowAction = EntityAction & { icon: ReactNode; onClick: () => void };

/** Another timer, in one line: resume it, or log and discard from its menu. */
export const TimerRow = ({ actions, matter, timer }: TimerProps) => {
  const t = useTranslations();
  const { busyReason, logDisabledReason, onDiscard, onLog, onToggle } = actions;
  const isRunning = timer.state === "running";
  const toggleLabel = t(
    isRunning ? "billing.globalTimer.pause" : "billing.globalTimer.resume",
  );
  const more: RowAction[] = [
    ...(onLog
      ? [
          {
            label: t("common.logTime"),
            icon: <ClockIcon />,
            disabled: logDisabledReason !== null,
            onClick: () => onLog(timer),
          },
        ]
      : []),
    ...(onDiscard
      ? [
          {
            label: t("billing.globalTimer.discard"),
            icon: <Trash2Icon />,
            onClick: () => onDiscard(timer),
          },
        ]
      : []),
  ];
  const [only, ...others] = more;
  return (
    <EntityActions
      actions={more}
      disabledReason={busyReason ?? undefined}
      label={t("common.actions")}
      render={<li />}
    >
      <div className="flex items-center gap-3 py-2.5">
        <TimerSubject matter={matter} size="row" timer={timer} />
        <TimerElapsed
          className="text-muted-foreground shrink-0 text-sm tabular-nums"
          timer={timer}
        />
        <div className="-me-1.5 flex shrink-0 items-center">
          {onToggle && (
            <Button
              aria-label={toggleLabel}
              disabled={busyReason !== null}
              disabledReason={busyReason}
              onClick={() => onToggle(timer)}
              size="icon-sm"
              tooltip={toggleLabel}
              variant="muted"
            >
              {isRunning ? <PauseIcon /> : <PlayIcon />}
            </Button>
          )}
          {/* A menu of one entry is that entry's button. */}
          {only !== undefined && others.length === 0 ? (
            <Button
              aria-label={only.label}
              disabled={busyReason !== null || only.disabled === true}
              disabledReason={busyReason ?? logDisabledReason}
              onClick={only.onClick}
              size="icon-sm"
              tooltip={only.label}
              variant="muted"
            >
              {only.icon}
            </Button>
          ) : (
            <EntityActionsButton size="sm" />
          )}
        </div>
      </div>
    </EntityActions>
  );
};
