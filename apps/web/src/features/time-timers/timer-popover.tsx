import { useRef, useState } from "react";
import type { ComponentProps, ReactNode } from "react";

import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { Popover, PopoverPanel, PopoverTitle } from "@stll/ui/popover";
import { TruncatedText } from "@stll/ui/truncated-text";

import { BlockingSubmissionGroup } from "@/components/blocking-form";
import { toMatterOption } from "@/components/workspaces/matter-combobox";
import {
  useTimerCommandPending,
  useTimerMutation,
  useTimerToggle,
} from "@/features/time-timers/mutations";
import { timeTimersOptions } from "@/features/time-timers/queries";
import { TimerElapsed } from "@/features/time-timers/timer-elapsed";
import { TimerError } from "@/features/time-timers/timer-error";
import { TimerForm } from "@/features/time-timers/timer-form";
import type { TimeTimer } from "@/features/time-timers/timer.logic";
import { useTimerStart } from "@/features/time-timers/use-timer-start";
import { usePermissions } from "@/hooks/use-permissions";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { workspacesNavigationOptions } from "@/lib/workspaces/queries";

type TimerPanelState =
  | { type: "list" }
  | { type: "start" }
  | { type: "confirm"; timer: TimeTimer }
  | { type: "discard"; timer: TimeTimer };

const resolveInitialMatter = <T extends Parameters<typeof toMatterOption>[0]>(
  matterById: Map<string, T>,
  panel: TimerPanelState,
) => {
  if (panel.type !== "confirm" || panel.timer.matterId === null) {
    return null;
  }
  const selectedMatter = matterById.get(panel.timer.matterId);
  return selectedMatter ? toMatterOption(selectedMatter) : null;
};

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
  const isLeftForPage = useRef(false);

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
        ref={popup}
        side={side}
      >
        <PopoverTitle>{t("billing.globalTimer.title")}</PopoverTitle>
        <TimerPanel editor={editor} onPanelChange={setPanel} panel={panel} />
      </PopoverPanel>
    </Popover>
  );
};

type TimerPanelProps = {
  editor: ReturnType<typeof useSingleFlight>;
  onPanelChange: (panel: TimerPanelState) => void;
  panel: TimerPanelState;
};

const TimerPanel = ({
  editor,
  onPanelChange: setPanel,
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
  const timerItems = timers.data?.pages.flatMap((page) => page.items);
  const matterById = new Map(
    matters.data?.workspaces.map((matter): [string, typeof matter] => [
      matter.id,
      matter,
    ]),
  );
  const initialMatter = resolveInitialMatter(matterById, panel);

  return (
    <>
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
          {timerItems?.map((timer) => {
            const matter =
              timer.matterId === null
                ? undefined
                : matterById.get(timer.matterId);
            return (
              <div className="flex flex-col gap-2 border-b pb-3" key={timer.id}>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <BidiText className="text-sm">
                      {timer.description || t("billing.narrativePlaceholder")}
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
                        disabled={commandPending}
                        disabledReason={t("common.saving")}
                        onClick={() => toggle(timer)}
                        variant="ghost"
                      >
                        {t(
                          timer.state === "running"
                            ? "billing.globalTimer.pause"
                            : "billing.globalTimer.resume",
                        )}
                      </Button>
                    )}
                    {start.type === "offered" && canUpdate && (
                      <Button
                        className="min-h-11"
                        disabled={commandPending || matters.isPending}
                        disabledReason={
                          commandPending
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
                        disabled={commandPending}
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
          {start.type === "offered" && (
            <Button
              disabled={commandPending || start.refusal !== null}
              disabledReason={start.refusal ?? t("common.saving")}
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
          isPending={commandPending}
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
    </>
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
