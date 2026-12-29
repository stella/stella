import { useRef, useState } from "react";
import type { ComponentProps, ReactNode, RefObject } from "react";

import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { Heading } from "@stll/ui/heading";
import { PlusIcon } from "@stll/ui/icons";
import type { MatterIdentity } from "@stll/ui/matter-icon";
import { Popover, PopoverPanel, PopoverTitle } from "@stll/ui/popover";
import { stellaToast } from "@stll/ui/toast";
import { containedEventHandler } from "@stll/ui/use-contained-handler";
import { cn } from "@stll/ui/utils";

import { BlockingSubmissionGroup } from "@/components/blocking-form";
import { toMatterOption } from "@/components/workspaces/matter-combobox";
import {
  useTimerCommandPending,
  useTimerMutation,
  useTimerToggle,
} from "@/features/time-timers/mutations";
import { timeTimersOptions } from "@/features/time-timers/queries";
import { TimerError } from "@/features/time-timers/timer-error";
import { TimerForm } from "@/features/time-timers/timer-form";
import {
  LeadTimer,
  type TimerActions,
  TimerRow,
  TimerSummary,
} from "@/features/time-timers/timer-list";
import { shownTimer, type TimeTimer } from "@/features/time-timers/timer.logic";
import { useTimerStart } from "@/features/time-timers/use-timer-start";
import { usePermissions } from "@/hooks/use-permissions";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { workspacesNavigationOptions } from "@/lib/workspaces/queries";

type TimerPanelState =
  | { type: "list" }
  | { type: "start" }
  | { type: "log"; timer: TimeTimer }
  | { type: "discard"; timer: TimeTimer };

type TimerPopoverProps = {
  /** What the panel shows first. */
  opensAt: "list" | "start";
  /** Where the panel stands; by default, its trigger. */
  anchor?: PopoverAnchor;
  align?: PopoverPlacement["align"];
  side?: PopoverPlacement["side"];
  /** Takes the focus on close where the trigger is about to go; else null. */
  focusOnClose?: () => HTMLElement | null;
  /**
   * The `PopoverTrigger`, and what stays beside it. The trigger stays for as
   * long as the panel is open, whatever becomes of the timer.
   */
  children: (open: boolean) => ReactNode;
};

type PopoverPlacement = ComponentProps<typeof PopoverPanel>;
type PopoverAnchor = PopoverPlacement["anchor"];

/** The timer panel, behind whichever control opens it. */
export const TimerPopover = ({
  opensAt,
  anchor,
  align = "end",
  side = "bottom",
  focusOnClose,
  children,
}: TimerPopoverProps) => {
  const t = useTranslations();
  const editor = useSingleFlight();
  const [open, setOpen] = useState(false);
  const [panel, setPanel] = useState<TimerPanelState>({ type: "list" });
  const popup = useRef<HTMLDivElement>(null);
  const entry = useRef<HTMLButtonElement>(null);
  const isTouched = useRef(false);
  const isLeftForPage = useRef(false);

  /**
   * Where a person starts in the step shown: at the button it marks, which is
   * never one that discards, or else in its first field. A touch starts at the
   * panel itself, which raises no keyboard.
   */
  const stepEntry = () =>
    isTouched.current
      ? popup.current
      : (entry.current ??
        popup.current?.querySelector<HTMLElement>("input, textarea") ??
        popup.current);

  // Someone who closed the panel by going elsewhere on the page stays there.
  // Base UI would bring them back: it takes a function's answer as an order.
  const focusAfterClose = () => {
    const focused = document.activeElement;
    if (
      isLeftForPage.current &&
      focused !== null &&
      focused !== document.body &&
      popup.current?.contains(focused) !== true
    ) {
      return false;
    }
    // `true` returns to the trigger.
    return focusOnClose?.() ?? true;
  };

  return (
    <Popover
      open={open}
      onOpenChange={(value, details) => {
        if (editor.isPending()) {
          details.cancel();
          return;
        }
        if (value) {
          setPanel({ type: opensAt });
        }
        isLeftForPage.current =
          details.reason === "outside-press" || details.reason === "focus-out";
        setOpen(value);
      }}
    >
      {children(open)}
      <PopoverPanel
        align={align}
        anchor={anchor}
        className="w-96 max-w-[calc(100vw-2rem)]"
        finalFocus={focusAfterClose}
        initialFocus={(interaction) => {
          isTouched.current = interaction === "touch";
          return stepEntry() ?? true;
        }}
        ref={popup}
        side={side}
      >
        {/* The timer leads the panel; its name is for assistive technology. */}
        <PopoverTitle className="sr-only">
          {t("billing.globalTimer.title")}
        </PopoverTitle>
        <div
          className="contents"
          // Also from the menus this panel opens elsewhere in the page.
          onKeyDownCapture={() => {
            isTouched.current = false;
          }}
          onPointerDownCapture={({ pointerType }) => {
            isTouched.current = pointerType === "touch";
          }}
        >
          <TimerPanel
            editor={editor}
            entry={entry}
            onClose={() => {
              isLeftForPage.current = false;
              setOpen(false);
            }}
            onPanelChange={setPanel}
            onStepShown={() => stepEntry()?.focus()}
            panel={panel}
          />
        </div>
      </PopoverPanel>
    </Popover>
  );
};

type TimerPanelProps = {
  editor: ReturnType<typeof useSingleFlight>;
  /** Marks the button where the step begins, if it is not a field. */
  entry: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  onPanelChange: (panel: TimerPanelState) => void;
  /** Another step took the place of the one the panel opened with, or later. */
  onStepShown: () => void;
  panel: TimerPanelState;
};

const TimerPanel = ({
  editor,
  entry,
  onClose,
  onPanelChange,
  onStepShown,
  panel,
}: TimerPanelProps) => {
  const t = useTranslations();
  const user = useAuthenticatedUser();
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
  const toggle = useTimerToggle(mutation);
  const commandPending = useTimerCommandPending();
  const start = useTimerStart();
  const canUpdate = usePermissions({ timeEntry: ["update"] });
  const canDelete = usePermissions({ timeEntry: ["delete"] });
  const items = timers.data?.pages.flatMap((page) => page.items);
  const canLog = canUpdate && start.type === "offered";
  // Undefined where none was read, as well as where the person has none.
  const lead = items === undefined ? undefined : shownTimer(items);
  const matterById = new Map(
    matters.data?.workspaces.map((matter): [string, typeof matter] => [
      matter.id,
      matter,
    ]),
  );
  const matterOf = (timer: TimeTimer) =>
    timer.matterId === null ? undefined : matterById.get(timer.matterId);

  // The pressed button leaves with its step, and takes the focus with it. The
  // step the panel opens with is Base UI's to focus, through `initialFocus`.
  const shownPanel = useRef(panel);
  const focusStep = useLatestCallback(onStepShown);
  useExternalSyncEffect(() => {
    if (shownPanel.current === panel) {
      return;
    }
    shownPanel.current = panel;
    focusStep();
  }, [focusStep, panel]);

  /** A refusal belongs to the step it was met in, so it goes with the step. */
  const showStep = (step: TimerPanelState) => {
    mutation.reset();
    onPanelChange(step);
  };
  /** Back to the timers, or out of the panel where `ended` was the last. */
  const leaveStep = (ended?: TimeTimer) => {
    const isAnyLeft =
      items === undefined || items.some((timer) => timer.id !== ended?.id);
    if (isAnyLeft) {
      showStep({ type: "list" });
      return;
    }
    onClose();
  };

  switch (panel.type) {
    case "list":
      return (
        <>
          <TimerReadStatus matters={matters} timers={timers} />
          <div className="flex flex-col">
            {items !== undefined && (
              <TimerList
                actions={{
                  busyReason: commandPending ? t("common.saving") : null,
                  logDisabledReason: matters.isPending
                    ? t("common.loading")
                    : null,
                  onDiscard: canDelete
                    ? (timer) => showStep({ type: "discard", timer })
                    : undefined,
                  onLog: canLog
                    ? (timer) => showStep({ type: "log", timer })
                    : undefined,
                  onToggle: canUpdate ? (timer) => toggle(timer) : undefined,
                }}
                matterOf={matterOf}
                error={mutation.error}
                mainAction={entry}
                timers={items}
              />
            )}
            {/* A refused command may be about a timer that is gone by now. */}
            {lead === undefined && (
              <div className="pb-4 empty:hidden">
                <TimerError error={mutation.error} />
              </div>
            )}
            {/* The buttons bring their own height: the edge below gives some up. */}
            <div
              className={cn(
                "-mb-2 flex items-center justify-between gap-2 empty:hidden",
                lead !== undefined && "border-t pt-2",
              )}
            >
              {start.type === "offered" && (
                <Button
                  // The icon, not its box, stands on the text's edge.
                  className="-ms-2.5"
                  disabled={commandPending || start.refusal !== null}
                  disabledReason={start.refusal ?? t("common.saving")}
                  onClick={containedEventHandler(() =>
                    showStep({ type: "start" }),
                  )}
                  ref={canLog && lead !== undefined ? undefined : entry}
                  variant="ghost"
                >
                  <PlusIcon />
                  {t("billing.startTimer")}
                </Button>
              )}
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
            </div>
          </div>
        </>
      );
    case "discard":
      return (
        <TimerDiscardConfirm
          error={mutation.error}
          isPending={commandPending}
          matter={matterOf(panel.timer)}
          cancelButton={entry}
          timer={panel.timer}
          onCancel={() => leaveStep()}
          onConfirm={() =>
            mutation.mutate(
              { type: "discard", id: panel.timer.id },
              { onSuccess: () => leaveStep(panel.timer) },
            )
          }
        />
      );
    case "start":
      return (
        <BlockingSubmissionGroup owner={editor}>
          <TimerForm
            initialMatter={null}
            timer={null}
            onCancel={() => leaveStep()}
            onDone={() => showStep({ type: "list" })}
          />
        </BlockingSubmissionGroup>
      );
    case "log": {
      const matter = matterOf(panel.timer);
      return (
        <BlockingSubmissionGroup owner={editor}>
          <TimerForm
            initialMatter={matter ? toMatterOption(matter) : null}
            key={panel.timer.id}
            timer={panel.timer}
            onCancel={() => leaveStep()}
            onDone={() => {
              stellaToast.add({
                type: "success",
                title: t("billing.quickEntry.entrySaved"),
              });
              leaveStep(panel.timer);
            }}
          />
        </BlockingSubmissionGroup>
      );
    }
    default:
      panel satisfies never;
      return panic("Unknown timer panel");
  }
};

type TimerReadStatusProps = {
  timers: {
    error: Error | null;
    isPending: boolean;
    refetch: () => Promise<unknown>;
  };
  matters: { error: Error | null };
};

/** Says that the timers are being read, or why they or the matters are not. */
const TimerReadStatus = ({ timers, matters }: TimerReadStatusProps) => {
  const t = useTranslations();
  return (
    <>
      {timers.isPending && (
        <p className="text-muted-foreground text-sm">{t("common.loading")}</p>
      )}
      {timers.error !== null && (
        <div className="flex items-center justify-between gap-2">
          <p className="text-destructive text-sm" role="alert">
            {timers.error.message}
          </p>
          <Button
            className="-me-2.5"
            onClick={() => detached(timers.refetch(), "global-timer.retry")}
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
    </>
  );
};

type TimerListProps = {
  actions: TimerActions;
  /** Shown under the lead timer; without one, the panel shows it. */
  error: Error | null;
  mainAction: RefObject<HTMLButtonElement | null>;
  matterOf: (timer: TimeTimer) => MatterIdentity | undefined;
  /** As read: a list that could not be read has no place here. */
  timers: TimeTimer[];
};

/** The timer the shell shows, in full, over the person's other timers. */
const TimerList = ({
  actions,
  error,
  mainAction,
  matterOf,
  timers,
}: TimerListProps) => {
  const lead = shownTimer(timers);
  if (lead === undefined) {
    return null;
  }
  const others = timers.filter((timer) => timer.id !== lead.id);
  return (
    <>
      <div className="flex flex-col gap-3 pb-4">
        <LeadTimer
          actions={actions}
          mainAction={mainAction}
          matter={matterOf(lead)}
          timer={lead}
        />
        <TimerError error={error} />
      </div>
      {others.length > 0 && (
        <ul className="divide-y border-t">
          {others.map((timer) => (
            <TimerRow
              actions={actions}
              key={timer.id}
              matter={matterOf(timer)}
              timer={timer}
            />
          ))}
        </ul>
      )}
    </>
  );
};

type TimerDiscardConfirmProps = {
  timer: TimeTimer;
  matter: MatterIdentity | undefined;
  error: Error | null;
  isPending: boolean;
  cancelButton: RefObject<HTMLButtonElement | null>;
  onCancel: () => void;
  onConfirm: () => void;
};

const TimerDiscardConfirm = ({
  timer,
  matter,
  error,
  isPending,
  cancelButton,
  onCancel,
  onConfirm,
}: TimerDiscardConfirmProps) => {
  const t = useTranslations();
  return (
    <div className="flex flex-col gap-4">
      <TimerSummary matter={matter} timer={timer} />
      <div className="flex flex-col gap-1 border-t pt-4">
        <Heading level={3} variant="label">
          {t("billing.globalTimer.discardConfirmTitle")}
        </Heading>
        <p className="text-muted-foreground text-sm text-pretty">
          {t("billing.globalTimer.discardConfirmDescription")}
        </p>
      </div>
      <TimerError error={error} />
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          disabled={isPending}
          disabledReason={t("common.saving")}
          onClick={containedEventHandler(onCancel)}
          ref={cancelButton}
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
