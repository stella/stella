"use client";

import * as React from "react";

import { panic } from "better-result";

import { useIsMounted, useKeyedState, useLatest } from "../effects/effects";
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
import { DestructiveActionConfirmation } from "./destructive-action-confirmation";

/**
 * How a confirmed action ended. The caller states it, so a write that is still
 * running or whose failure was swallowed cannot close the dialog as done:
 * `done` closes it, `failed` keeps it open, and `keep-open` leaves what comes
 * next to the caller.
 */
type DestructiveConfirmOutcome = "done" | "failed" | "keep-open";

type ConfirmRun = {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => Promise<DestructiveConfirmOutcome>;
};

/**
 * Runs the action once at a time. The phase belongs to one open dialog: closing
 * it starts over, and an answer that comes later reaches nothing.
 */
const useConfirmRun = ({ isOpen, onClose, onConfirm }: ConfirmRun) => {
  const [phase, setPhase] = useKeyedState<"idle" | "pending" | "failed">(
    isOpen,
    "idle",
  );
  // Each opening has a setter of its own, which names it.
  const opening = useLatest(setPhase);
  const running = React.useRef<typeof setPhase | null>(null);
  const isMounted = useIsMounted();

  const isRunning = () => running.current === setPhase;
  const run = async () => {
    // Two presses can land before the pending state renders.
    if (isRunning()) {
      return;
    }
    running.current = setPhase;
    setPhase("pending");
    let outcome: DestructiveConfirmOutcome = "failed";
    try {
      outcome = await onConfirm();
    } catch {
      // The caller reports the error; here it only must not look like success.
    }
    // Deleting the item can take this dialog with it, and the caller can have
    // opened it for another item.
    if (!isMounted() || opening.current !== setPhase) {
      return;
    }
    running.current = null;
    switch (outcome) {
      case "failed":
        setPhase("failed");
        return;
      case "keep-open":
        setPhase("idle");
        return;
      case "done":
        onClose();
        return;
      default:
        outcome satisfies never;
        panic("Unhandled confirm outcome");
    }
  };

  return {
    isRunning,
    phase,
    // `run` settles a failed action itself, so a rejection here is a bug. The
    // platform error channel surfaces it while the design-system layer stays
    // free of an app-specific telemetry channel.
    start: () => {
      run().catch(reportError);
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
  description: React.ReactNode;
  /** Shown in the dialog when the action fails. */
  failureMessage: React.ReactNode;
  inputLabel: React.ReactNode;
  loading?: boolean | undefined;
  /** Settles with the write; a rejection counts as `failed`. */
  onConfirm: () => Promise<DestructiveConfirmOutcome>;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  title: React.ReactNode;
};

/** For the removals where the person types the name. */
const DestructiveConfirmDialog = ({
  cancelLabel,
  confirmLabel,
  confirmation,
  description,
  failureMessage,
  inputLabel,
  loading = false,
  onConfirm,
  onOpenChange,
  open,
  title,
}: DestructiveConfirmDialogProps) => {
  const [typed, setTyped] = useKeyedState(open, "");
  const { phase, start } = useConfirmRun({
    isOpen: open,
    onClose: () => onOpenChange(false),
    onConfirm,
  });
  return (
    <AlertDialog onOpenChange={onOpenChange} open={open}>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogPanel className="space-y-3">
          <DestructiveActionConfirmation
            confirmation={confirmation}
            label={inputLabel}
            onValueChange={setTyped}
            placeholder={confirmation}
            value={typed}
          />
          {phase === "failed" ? (
            <ConfirmFailure>{failureMessage}</ConfirmFailure>
          ) : null}
        </AlertDialogPanel>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="ghost" />}>
            {cancelLabel}
          </AlertDialogClose>
          <Button
            disabled={typed !== confirmation}
            disabledReason={inputLabel}
            loading={loading || phase === "pending"}
            onClick={start}
            variant="destructive"
          >
            {confirmLabel}
          </Button>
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
  /** Shown in the dialog when the action fails. */
  failureMessage: React.ReactNode;
  /** Another way on, between Cancel and the action. */
  alternative?: React.ReactNode;
  /** Settles with the write; a rejection counts as `failed`. */
  onConfirm: () => Promise<DestructiveConfirmOutcome>;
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
  description,
  failureMessage,
  onConfirm,
  onOpenChange,
  open,
  title,
  trigger,
}: DestructiveConfirmProps) => {
  const [triggered, setTriggered] = React.useState(false);
  const isOpen = open ?? triggered;
  const show = (nextOpen: boolean) => {
    setTriggered(nextOpen);
    onOpenChange?.(nextOpen);
  };
  const { isRunning, phase, start } = useConfirmRun({
    isOpen,
    onClose: () => show(false),
    onConfirm,
  });
  const changeOpen = (nextOpen: boolean) => {
    // The outcome of a running delete is always shown.
    if (!isRunning()) {
      show(nextOpen);
    }
  };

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
        {phase === "failed" ? (
          <AlertDialogPanel>
            <ConfirmFailure>{failureMessage}</ConfirmFailure>
          </AlertDialogPanel>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogClose
            disabled={phase === "pending"}
            render={<Button variant="ghost" />}
          >
            {cancelLabel}
          </AlertDialogClose>
          {alternative === undefined ? null : (
            <fieldset className="contents" disabled={phase === "pending"}>
              {alternative}
            </fieldset>
          )}
          <Button
            loading={phase === "pending"}
            onClick={start}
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
  DestructiveConfirmDialogProps,
  DestructiveConfirmOutcome,
  DestructiveConfirmProps,
};
