"use client";

import * as React from "react";

import { useIsMounted } from "../effects/effects";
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
import {
  DestructiveActionConfirmation,
  useDestructiveActionConfirmation,
} from "./destructive-action-confirmation";

/**
 * What a settled confirm asks of the dialog, so the caller need not throw:
 * `keep-open` when the caller shows what comes next, `failed` when
 * `DestructiveConfirm` should show its failure message.
 */
type DestructiveConfirmOutcome = "keep-open" | "failed";

type DestructiveConfirmDialogProps = {
  cancelLabel: React.ReactNode;
  confirmLabel: React.ReactNode;
  confirmation: string;
  description: React.ReactNode;
  inputLabel: React.ReactNode;
  loading?: boolean | undefined;
  /** Settles to `"keep-open"` to keep the dialog; anything else closes it. */
  onConfirm: () => unknown;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  title: React.ReactNode;
};

const DestructiveConfirmDialog = ({
  cancelLabel,
  confirmLabel,
  confirmation,
  description,
  inputLabel,
  loading = false,
  onConfirm,
  onOpenChange,
  open,
  title,
}: DestructiveConfirmDialogProps) => {
  const typedConfirmation = useDestructiveActionConfirmation(confirmation);

  const handleOpenChange = (nextOpen: boolean) => {
    onOpenChange(nextOpen);
    if (!nextOpen) {
      typedConfirmation.reset();
    }
  };

  const handleConfirm = async () => {
    if (!typedConfirmation.confirmed) {
      return;
    }

    try {
      const outcome: unknown = await onConfirm();
      if (outcome !== "keep-open" && outcome !== "failed") {
        handleOpenChange(false);
      }
    } catch {
      // Callers surface mutation errors; keep the dialog open for retry.
    }
  };

  const handleConfirmClick = () => {
    // `handleConfirm` settles a failed confirm itself, so a rejection here is
    // a bug. The platform error channel surfaces it while the design-system
    // layer stays free of an app-specific telemetry channel.
    handleConfirm().catch(reportError);
  };

  return (
    <AlertDialog onOpenChange={handleOpenChange} open={open}>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogPanel>
          <DestructiveActionConfirmation
            confirmation={confirmation}
            label={inputLabel}
            onValueChange={typedConfirmation.onValueChange}
            placeholder={confirmation}
            value={typedConfirmation.value}
          />
        </AlertDialogPanel>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="ghost" />}>
            {cancelLabel}
          </AlertDialogClose>
          <Button
            disabled={!typedConfirmation.confirmed}
            disabledReason={inputLabel}
            loading={loading}
            onClick={handleConfirmClick}
            variant="destructive"
          >
            {confirmLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};

type DestructiveConfirmProps = {
  cancelLabel: React.ReactNode;
  /** The verb and its object: "Delete rate table", never "Confirm". */
  confirmLabel: React.ReactNode;
  /** What goes with the item, and whether it can come back. */
  description: React.ReactNode;
  /** Shown in the dialog when the action rejects. */
  failureMessage: React.ReactNode;
  /** Another way on, between Cancel and the action. */
  alternative?: React.ReactNode;
  /**
   * Settles with the write. A rejection or `"failed"` keeps the dialog open
   * and shows `failureMessage`; `"keep-open"` leaves what comes next to the
   * caller.
   */
  onConfirm: () => Promise<unknown>;
  /** Names the item. */
  title: React.ReactNode;
} & (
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
  const [phase, setPhase] = React.useState<"idle" | "pending" | "failed">(
    "idle",
  );
  // Two presses can land before the pending state renders.
  const running = React.useRef(false);
  const isMounted = useIsMounted();

  const changeOpen = (nextOpen: boolean) => {
    // The outcome of a running delete is always shown.
    if (running.current) {
      return;
    }
    setPhase("idle");
    setTriggered(nextOpen);
    onOpenChange?.(nextOpen);
  };

  const run = async () => {
    if (running.current) {
      return;
    }
    running.current = true;
    setPhase("pending");
    let outcome: unknown = "failed";
    try {
      outcome = await onConfirm();
    } catch {
      // The caller reports the error; here it only must not look like success.
    }
    running.current = false;
    // Deleting the item can take this dialog with it.
    if (!isMounted()) {
      return;
    }
    switch (outcome) {
      case "failed":
        setPhase("failed");
        return;
      case "keep-open":
        setPhase("idle");
        return;
      default:
        changeOpen(false);
    }
  };

  return (
    <AlertDialog onOpenChange={changeOpen} open={open ?? triggered}>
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
            <p className="text-destructive-foreground text-sm" role="alert">
              {failureMessage}
            </p>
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
            onClick={() => {
              run().catch(reportError);
            }}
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
