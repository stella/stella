"use client";

import * as React from "react";

import { Result } from "better-result";

import {
  useIsMounted,
  useKeyedState,
  useLatest,
  useMountEffect,
} from "../effects/effects";
import { destructiveConfirmationState } from "../lib/destructive-confirmation";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPanel,
  AlertDialogPopup,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "./alert-dialog";
import { Button } from "./button";
import { DecisionBar } from "./decision-bar";
import { DestructiveActionConfirmation } from "./destructive-action-confirmation";
import { stellaToast } from "./toast";

type DestructiveConfirmFailure = {
  type: "failed";
  /** The reason, in the words the person reads. */
  message: string;
};

/**
 * How a confirmed action ended. The caller states it, so a write that is still
 * running or whose failure was swallowed cannot close the dialog as done:
 * `done` closes it, a failure keeps it open with its reason, and `keep-open`
 * leaves what comes next to the caller.
 */
type DestructiveConfirmOutcome =
  "done" | "keep-open" | DestructiveConfirmFailure;

type ConfirmAction = () => Promise<DestructiveConfirmOutcome>;

type ConfirmPhase =
  | { type: "idle" }
  | { type: "pending"; action: "confirm" | "alternative" }
  | DestructiveConfirmFailure;

const IDLE: ConfirmPhase = { type: "idle" };

/**
 * The reason for a rejected action, or null when the failure already raised a
 * notice with a step of its own, such as signing in again.
 */
type DescribeFailure = (error: unknown) => string | null;

type ConfirmRun = {
  isOpen: boolean;
  describeFailure: DescribeFailure;
  onOpenChange: (open: boolean) => void;
  /** Runs once an action left this very opening open without a message. */
  onKeptOpen?: () => void;
};

/**
 * Runs one action at a time and owns when its dialog may close: never while an
 * action runs. The phase belongs to one open dialog, so an answer that comes
 * after it is gone says a failure in a toast instead.
 */
const useConfirmRun = ({
  isOpen,
  describeFailure,
  onOpenChange,
  onKeptOpen,
}: ConfirmRun) => {
  const [phase, setPhase] = useKeyedState<ConfirmPhase>(isOpen, IDLE);
  // Each opening has a setter of its own, which names it.
  const opening = useLatest(setPhase);
  const running = React.useRef<typeof setPhase | null>(null);
  const isMounted = useIsMounted();

  // The part of the page holding this dialog can go while the question is
  // open. The caller's state outlives it, so the caller hears that it closed;
  // otherwise the question would come back by itself with that part. A dialog
  // mounted open is there because of the caller's state: when it goes, that
  // state has changed already and may name another dialog.
  const [mountedOpen] = React.useState(isOpen);
  const caller = useLatest({ isOpen, onOpenChange });
  const closed = React.useRef<typeof setPhase | null>(null);
  const changeOpen = (nextOpen: boolean) => {
    closed.current = nextOpen ? null : setPhase;
    onOpenChange(nextOpen);
  };
  useMountEffect(() => () => {
    if (
      !mountedOpen &&
      caller.current.isOpen &&
      closed.current !== opening.current
    ) {
      caller.current.onOpenChange(false);
    }
  });

  const isRunning = () => running.current === setPhase;
  const settle = async (
    action: ConfirmAction,
  ): Promise<DestructiveConfirmOutcome> => {
    const settled = await Result.tryPromise({
      try: action,
      catch: (error) => error,
    });
    if (Result.isOk(settled)) {
      return settled.value;
    }
    const message = describeFailure(settled.error);
    return message === null ? "keep-open" : { type: "failed", message };
  };
  const run = async (
    name: "confirm" | "alternative",
    action: ConfirmAction,
  ) => {
    // Two presses can land before the pending state renders.
    if (isRunning()) {
      return;
    }
    running.current = setPhase;
    setPhase({ type: "pending", action: name });
    const outcome = await settle(action);
    // Deleting the item can take this dialog with it, and the caller can have
    // opened it for another item.
    if (!isMounted() || opening.current !== setPhase) {
      if (typeof outcome === "object") {
        stellaToast.add({ title: outcome.message, type: "error" });
      }
      return;
    }
    running.current = null;
    switch (outcome) {
      case "keep-open":
        setPhase(IDLE);
        onKeptOpen?.();
        return;
      case "done":
        changeOpen(false);
        return;
      default:
        setPhase(outcome);
    }
  };

  return {
    changeOpen: (nextOpen: boolean) => {
      if (!isRunning()) {
        changeOpen(nextOpen);
      }
    },
    phase,
    // `run` settles a failed action itself, so a rejection here is a bug. The
    // platform error channel surfaces it while the design-system layer stays
    // free of an app-specific telemetry channel.
    start: (name: "confirm" | "alternative", action: ConfirmAction) => {
      run(name, action).catch(reportError);
    },
  };
};

const ConfirmFailure = ({ children }: { children: React.ReactNode }) => (
  <p className="text-destructive-foreground text-sm" role="alert">
    {children}
  </p>
);

type DestructiveConfirmDialogProps = {
  cancelLabel: React.ReactNode;
  confirmLabel: React.ReactNode;
  confirmation: string;
  /** What the person has to know first; stands above the name. */
  children?: React.ReactNode;
  description: React.ReactNode;
  /** Says why a rejected action failed. */
  describeFailure: DescribeFailure;
  /** Keeps the action off, whatever is typed, and says why. */
  disabledReason?: string | undefined;
  inputLabel: React.ReactNode;
  loading?: boolean | undefined;
  /** Settles with the write; a rejection goes through `describeFailure`. */
  onConfirm: ConfirmAction;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  title: React.ReactNode;
};

/** For the removals where the person types the name. */
const DestructiveConfirmDialog = ({
  cancelLabel,
  children,
  confirmLabel,
  confirmation,
  describeFailure,
  description,
  disabledReason,
  inputLabel,
  loading = false,
  onConfirm,
  onOpenChange,
  open,
  title,
}: DestructiveConfirmDialogProps) => {
  const [typed, setTyped] = useKeyedState(open, "");
  const { confirmed } = destructiveConfirmationState({
    confirmation,
    value: typed,
  });
  const nameField = React.useRef<HTMLInputElement>(null);
  const { changeOpen, phase, start } = useConfirmRun({
    isOpen: open,
    describeFailure,
    onOpenChange,
    // Asked again, the person reads first: another Enter must not confirm.
    // Focus that something outside the dialog took, such as a sign-in, stays.
    onKeptOpen: () => {
      const { activeElement, body } = document;
      const dialog = nameField.current?.closest('[role="alertdialog"]');
      if (activeElement === body || dialog?.contains(activeElement) === true) {
        nameField.current?.focus();
      }
    },
  });
  const pending = phase.type === "pending";
  return (
    <AlertDialog onOpenChange={changeOpen} open={open}>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogPanel className="space-y-3">
          {children}
          <DestructiveActionConfirmation
            confirmation={confirmation}
            label={inputLabel}
            onValueChange={setTyped}
            placeholder={confirmation}
            ref={nameField}
            value={typed}
          />
          {phase.type === "failed" ? (
            <ConfirmFailure>{phase.message}</ConfirmFailure>
          ) : null}
        </AlertDialogPanel>
        <AlertDialogFooter>
          <DecisionBar
            footer
            cancel={
              <AlertDialogClose
                disabled={pending}
                render={<Button variant="outline" />}
              >
                {cancelLabel}
              </AlertDialogClose>
            }
            main={
              <Button
                disabled={disabledReason !== undefined || !confirmed}
                disabledReason={disabledReason ?? inputLabel}
                loading={loading || pending}
                onClick={() => start("confirm", onConfirm)}
                variant="destructive"
              >
                {confirmLabel}
              </Button>
            }
          />
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};

type DestructiveConfirmContentProps = {
  cancelLabel: React.ReactNode;
  /** The verb and its object: "Delete rate table", never "Confirm". */
  confirmLabel: React.ReactNode;
  /** What goes with the item, and whether it can come back. */
  description: React.ReactNode;
  /** Says why a rejected action failed. */
  describeFailure: DescribeFailure;
  /** Another way on, between Cancel and the action. */
  alternative?: { label: React.ReactNode; onConfirm: ConfirmAction };
  /** Settles with the write; a rejection goes through `describeFailure`. */
  onConfirm: ConfirmAction;
  /** Names the item. */
  title: React.ReactNode;
};

type DestructiveConfirmProps = DestructiveConfirmContentProps &
  (
    | {
        /** The button that opens the dialog and takes the focus back. */
        trigger: React.ReactElement;
        open?: undefined;
        onOpenChange?: undefined;
      }
    | {
        trigger?: undefined;
        open: boolean;
        onOpenChange: (open: boolean) => void;
      }
  );

/**
 * Asks once before one item is deleted. `DestructiveConfirmDialog` is for the
 * removals where the person types the name.
 */
const DestructiveConfirm = ({
  alternative,
  cancelLabel,
  confirmLabel,
  describeFailure,
  description,
  onConfirm,
  onOpenChange,
  open,
  title,
  trigger,
}: DestructiveConfirmProps) => {
  const [triggered, setTriggered] = React.useState(false);
  const isOpen = open ?? triggered;
  const { changeOpen, phase, start } = useConfirmRun({
    isOpen,
    describeFailure,
    onOpenChange: (nextOpen) => {
      setTriggered(nextOpen);
      onOpenChange?.(nextOpen);
    },
  });
  const pending = phase.type === "pending" ? phase.action : null;

  return (
    <AlertDialog onOpenChange={changeOpen} open={isOpen}>
      {trigger === undefined ? null : (
        <AlertDialogTrigger nativeButton render={trigger} />
      )}
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle className="leading-snug wrap-anywhere">
            {title}
          </AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        {phase.type === "failed" ? (
          <AlertDialogPanel>
            <ConfirmFailure>{phase.message}</ConfirmFailure>
          </AlertDialogPanel>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogClose
            disabled={pending !== null}
            render={<Button variant="ghost" />}
          >
            {cancelLabel}
          </AlertDialogClose>
          {alternative === undefined ? null : (
            <Button
              disabled={pending === "confirm"}
              disabledReason={confirmLabel}
              loading={pending === "alternative"}
              onClick={() => start("alternative", alternative.onConfirm)}
              variant="outline"
            >
              {alternative.label}
            </Button>
          )}
          <Button
            disabled={pending === "alternative"}
            disabledReason={alternative?.label}
            loading={pending === "confirm"}
            onClick={() => start("confirm", onConfirm)}
            variant="destructive"
          >
            {confirmLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};

export { DestructiveConfirm, DestructiveConfirmDialog };
export type {
  DescribeFailure,
  DestructiveConfirmDialogProps,
  DestructiveConfirmOutcome,
  DestructiveConfirmProps,
};
