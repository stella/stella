import { useState } from "react";

import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { TaggedError } from "better-result";
import { useNow, useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { ClockIcon } from "@stll/ui/icons";
import {
  Popover,
  PopoverPanel,
  PopoverTitle,
  PopoverTrigger,
} from "@stll/ui/popover";
import { TruncatedText } from "@stll/ui/truncated-text";

import { BlockingSubmissionGroup } from "@/components/blocking-form";
import { toMatterOption } from "@/components/workspaces/matter-combobox";
import { useTimerMutation } from "@/features/time-timers/mutations";
import { timeTimersOptions } from "@/features/time-timers/queries";
import { TimerError } from "@/features/time-timers/timer-error";
import { TimerForm } from "@/features/time-timers/timer-form";
import {
  elapsedTimerSeconds,
  formatTimerSeconds,
  runningTimer,
  type TimeTimer,
} from "@/features/time-timers/timer.logic";
import { usePermissions } from "@/hooks/use-permissions";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { useFormatter } from "@/i18n/formatting-context";
import { useAnalytics } from "@/lib/analytics/provider";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { workspacesNavigationOptions } from "@/lib/workspaces/queries";

type TimerPanelState =
  | { type: "list" }
  | { type: "start" }
  | { type: "confirm"; timer: TimeTimer }
  | { type: "discard"; timer: TimeTimer };

class TimerSnapshotConflictError extends TaggedError(
  "TimerSnapshotConflictError",
)<{
  message: string;
  runningCount: number;
}> {}

const resolveInitialMatter = <T extends Parameters<typeof toMatterOption>[0]>(
  matterById: Map<string, T>,
  panel: TimerPanelState,
  workspaceId: string | undefined,
) => {
  const selectedMatterId =
    panel.type === "confirm" ? panel.timer.matterId : workspaceId;
  if (selectedMatterId === undefined || selectedMatterId === null) {
    return null;
  }
  const selectedMatter = matterById.get(selectedMatterId);
  return selectedMatter ? toMatterOption(selectedMatter) : null;
};

export const GlobalTimerContent = ({
  workspaceId,
}: {
  workspaceId?: string;
}) => {
  const t = useTranslations();
  const user = useAuthenticatedUser();
  const analytics = useAnalytics();
  const editor = useSingleFlight();
  const [open, setOpen] = useState(false);
  const [panel, setPanel] = useState<TimerPanelState>({ type: "list" });
  const timers = useInfiniteQuery(
    timeTimersOptions(user.activeOrganizationId, user.id),
  );
  const matters = useQuery(
    workspacesNavigationOptions({
      organizationId: user.activeOrganizationId,
      userId: user.id,
    }),
  );
  const mutation = useTimerMutation();
  const canCreate = usePermissions({ timeEntry: ["create"] });
  const canUpdate = usePermissions({ timeEntry: ["update"] });
  const canDelete = usePermissions({ timeEntry: ["delete"] });
  const timerItems = timers.data?.pages.flatMap((page) => page.items);
  const active =
    timerItems === undefined ? undefined : runningTimer(timerItems);
  const runningCount =
    timerItems?.filter((timer) => timer.state === "running").length ?? 0;
  useExternalSyncEffect(() => {
    if (runningCount > 1) {
      analytics.captureError(
        new TimerSnapshotConflictError({
          message: "Multiple running timers in paginated snapshot",
          runningCount,
        }),
        {
          fingerprintKey: "GlobalTimerContent:TimerSnapshotConflictError",
          scope: {
            type: "handler",
            handlerId: "GlobalTimerContent:TimerSnapshotConflictError",
          },
        },
      );
    }
  }, [analytics, runningCount]);
  const matterById = new Map(
    matters.data?.workspaces.map((matter): [string, typeof matter] => [
      matter.id,
      matter,
    ]),
  );
  const initialMatter = resolveInitialMatter(matterById, panel, workspaceId);

  return (
    <div className="flex items-center">
      <Popover
        open={open}
        onOpenChange={(value, details) => {
          if (editor.isPending()) {
            details.cancel();
            return;
          }
          setOpen(value);
          setPanel({ type: "list" });
          mutation.reset();
        }}
      >
        <PopoverTrigger
          render={
            <Button
              size={active ? "default" : "icon-sm"}
              variant="ghost"
              aria-label={t("billing.globalTimer.title")}
              tooltip={t("billing.globalTimer.title")}
            />
          }
        >
          <ClockIcon className="size-4" />
          {active ? (
            <TimerElapsed className="text-sm tabular-nums" timer={active} />
          ) : (
            <span className="sr-only">{t("billing.globalTimer.title")}</span>
          )}
        </PopoverTrigger>
        <PopoverPanel align="end" className="w-96 max-w-[calc(100vw-2rem)]">
          <PopoverTitle>{t("billing.globalTimer.title")}</PopoverTitle>
          {panel.type === "list" && (
            <>
              {timers.isPending && (
                <p className="text-muted-foreground text-sm">
                  {t("common.loading")}
                </p>
              )}
              {timers.error !== null && (
                <div className="flex items-center gap-2">
                  <p className="text-destructive text-sm" role="alert">
                    {timers.error.message}
                  </p>
                  <Button
                    onClick={() =>
                      detached(timers.refetch(), "global-timer.retry")
                    }
                    variant="ghost"
                  >
                    {t("common.retry")}
                  </Button>
                </div>
              )}
              {matters.error !== null && (
                <p className="text-destructive text-sm" role="alert">
                  {matters.error.message}
                </p>
              )}
              {timerItems?.map((timer) => {
                const matter =
                  timer.matterId === null
                    ? undefined
                    : matterById.get(timer.matterId);
                return (
                  <div
                    className="flex flex-col gap-2 border-b pb-3"
                    key={timer.id}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <BidiText className="text-sm">
                          {timer.description ||
                            t("billing.narrativePlaceholder")}
                        </BidiText>
                        {matter && (
                          <BidiText
                            as="p"
                            className="text-muted-foreground text-xs"
                          >
                            {matter.name}
                          </BidiText>
                        )}
                      </div>
                      <TimerElapsed
                        className="shrink-0 text-sm tabular-nums"
                        timer={timer}
                      />
                    </div>
                    {(canUpdate || canDelete) && (
                      <div className="flex flex-wrap gap-1">
                        {canUpdate && (
                          <Button
                            className="min-h-11"
                            disabled={mutation.isPending}
                            disabledReason={t("common.saving")}
                            onClick={() =>
                              mutation.mutate({
                                type:
                                  timer.state === "running"
                                    ? "pause"
                                    : "resume",
                                id: timer.id,
                              })
                            }
                            variant="ghost"
                          >
                            {t(
                              timer.state === "running"
                                ? "billing.globalTimer.pause"
                                : "billing.globalTimer.resume",
                            )}
                          </Button>
                        )}
                        {canCreate && canUpdate && (
                          <Button
                            className="min-h-11"
                            disabled={mutation.isPending || matters.isPending}
                            disabledReason={
                              mutation.isPending
                                ? t("common.saving")
                                : t("common.loading")
                            }
                            onClick={() => {
                              mutation.reset();
                              setPanel({ type: "confirm", timer });
                            }}
                            variant="outline"
                          >
                            {t("billing.globalTimer.confirm")}
                          </Button>
                        )}
                        {canDelete && (
                          <Button
                            className="min-h-11"
                            disabled={mutation.isPending}
                            disabledReason={t("common.saving")}
                            onClick={() => {
                              mutation.reset();
                              setPanel({ type: "discard", timer });
                            }}
                            variant="ghost"
                          >
                            {t("billing.globalTimer.discard")}
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
              {timers.hasNextPage && (
                <Button
                  disabled={timers.isFetchingNextPage}
                  disabledReason={t("common.loading")}
                  onClick={() =>
                    detached(timers.fetchNextPage(), "global-timer.load-more")
                  }
                  variant="ghost"
                >
                  {t(
                    timers.isFetchingNextPage
                      ? "common.loading"
                      : "common.loadMore",
                  )}
                </Button>
              )}
              <TimerError error={mutation.error} />
              {canCreate && (
                <Button
                  disabled={
                    mutation.isPending ||
                    (workspaceId !== undefined && matters.isPending)
                  }
                  disabledReason={
                    mutation.isPending
                      ? t("common.saving")
                      : t("common.loading")
                  }
                  onClick={() => setPanel({ type: "start" })}
                >
                  {t("billing.startTimer")}
                </Button>
              )}
            </>
          )}
          {panel.type === "discard" && (
            <TimerDiscardConfirm
              error={mutation.error}
              isPending={mutation.isPending}
              matterName={
                panel.timer.matterId
                  ? matterById.get(panel.timer.matterId)?.name
                  : undefined
              }
              timer={panel.timer}
              onCancel={() => setPanel({ type: "list" })}
              onConfirm={() =>
                mutation.mutate(
                  { type: "discard", id: panel.timer.id },
                  { onSuccess: () => setPanel({ type: "list" }) },
                )
              }
            />
          )}
          {(panel.type === "start" || panel.type === "confirm") && (
            <BlockingSubmissionGroup owner={editor}>
              <TimerForm
                key={panel.type === "confirm" ? panel.timer.id : "start"}
                initialMatter={initialMatter}
                timer={panel.type === "confirm" ? panel.timer : null}
                onDone={() => setPanel({ type: "list" })}
              />
            </BlockingSubmissionGroup>
          )}
        </PopoverPanel>
      </Popover>
      {active && canUpdate && (
        <Button
          className="min-h-11"
          disabled={mutation.isPending || editor.pending}
          disabledReason={t("common.saving")}
          onClick={() => {
            if (editor.isPending()) {
              return;
            }
            setOpen(true);
            mutation.mutate({ type: "pause", id: active.id });
          }}
          variant="ghost"
        >
          {t("billing.globalTimer.pause")}
        </Button>
      )}
    </div>
  );
};

const TimerDiscardConfirm = ({
  timer,
  matterName,
  error,
  isPending,
  onCancel,
  onConfirm,
}: {
  timer: TimeTimer;
  matterName: string | undefined;
  error: Error | null;
  isPending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) => {
  const t = useTranslations();
  const title =
    matterName ?? (timer.description || t("billing.narrativePlaceholder"));
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <p className="text-sm font-medium">
          {t("billing.globalTimer.discardConfirmTitle")}
        </p>
        <p className="text-muted-foreground text-xs text-pretty">
          {t("billing.globalTimer.discardConfirmDescription")}
        </p>
      </div>
      <div className="border-border bg-muted/40 flex flex-col gap-1 rounded-md border p-2.5 text-xs">
        <div className="flex items-center justify-between gap-2">
          <TruncatedText className="font-medium">
            <BidiText>{title}</BidiText>
          </TruncatedText>
          <TimerElapsed
            className="shrink-0 font-mono tabular-nums"
            timer={timer}
          />
        </div>
        {timer.matterId !== null && timer.description && (
          <TruncatedText
            className="text-muted-foreground"
            lines={2}
            render={<p />}
          >
            <BidiText>{timer.description}</BidiText>
          </TruncatedText>
        )}
      </div>
      <TimerError error={error} />
      <div className="flex justify-end gap-2">
        <Button
          disabled={isPending}
          disabledReason={t("common.saving")}
          onClick={onCancel}
          variant="ghost"
        >
          {t("common.cancel")}
        </Button>
        <Button
          disabled={isPending}
          disabledReason={t("common.saving")}
          onClick={onConfirm}
          variant="destructive"
        >
          {t("billing.globalTimer.discardConfirmAction")}
        </Button>
      </div>
    </div>
  );
};

/**
 * A timer's elapsed time. The one-second clock lives here, not in the header
 * control, so it ticks only while something shows a timer (a running timer in
 * the trigger, or the open popover's list) and only for a running timer: an
 * idle header never re-renders.
 */
const TimerElapsed = ({
  className,
  timer,
}: {
  className: string;
  timer: TimeTimer;
}) => {
  const format = useFormatter();
  const now = useNow(
    timer.state === "running" ? { updateInterval: 1000 } : {},
  ).getTime();
  return (
    <bdi className={className}>
      {formatTimerSeconds({
        seconds: elapsedTimerSeconds(timer, now),
        formatNumber: (value) =>
          format.number(value, { minimumIntegerDigits: 2, useGrouping: false }),
      })}
    </bdi>
  );
};
