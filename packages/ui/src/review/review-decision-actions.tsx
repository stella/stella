import type { ReactNode } from "react";

import { panic } from "better-result";

import { Button } from "../components/button";
import { CheckIcon, RotateCcwIcon, XIcon } from "../icons";
import { cn } from "../lib/utils";

/**
 * Where a reviewable item stands. Undecided items offer accept/reject;
 * decided ones offer the way back (revert the applied change, or reopen the
 * decision). `applying` is undecided but in flight: the same pair, inert,
 * so the row does not resize while the write lands.
 */
export type ReviewDecisionState =
  "pending" | "accepted" | "rejected" | "dismissed" | "applying";

export type ReviewDecisionSize = "xs" | "sm";

/**
 * How loudly the pair speaks. `primary` fills Accept, for a surface with one
 * item under review; `quiet` keeps both outlined and ghosted, for a list of
 * items whose one accent is a batch action such as "Accept all".
 */
export type ReviewDecisionEmphasis = "primary" | "quiet";

const ACCEPT_VARIANT = {
  primary: "default",
  quiet: "outline",
} as const satisfies Record<ReviewDecisionEmphasis, string>;

const REJECT_VARIANT = {
  primary: "outline",
  quiet: "ghost",
} as const satisfies Record<ReviewDecisionEmphasis, string>;

type ReviewDecisionActionsProps = {
  onAccept?: (() => void) | undefined;
  onReject?: (() => void) | undefined;
  onRevert?: (() => void) | undefined;
  onReopen?: (() => void) | undefined;
  size?: ReviewDecisionSize;
  emphasis?: ReviewDecisionEmphasis;
  /** Labels are supplied by the host: this package carries no catalogs. */
  acceptLabel?: ReactNode;
  rejectLabel?: ReactNode;
  revertLabel?: ReactNode;
  /** The buttons' accessible names where several rows offer the same
   *  decision, each naming its own item; they start with the visible label. */
  acceptName?: string | undefined;
  rejectName?: string | undefined;
  /** Accessible name for the icon-only reopen control. */
  reopenLabel?: string | undefined;
  acceptTooltip?: ReactNode;
  rejectTooltip?: ReactNode;
  disabledReason?: string | undefined;
  /** Why accepting alone is refused; the way out stays open. */
  acceptDisabledReason?: string | undefined;
  className?: string;
} & (
  | { state: Exclude<ReviewDecisionState, "applying">; applyingReason?: never }
  | { state: ReviewDecisionState; applyingReason: string }
);

/** Accept / reject / revert / reopen, in one shape, for every review surface. */
export const ReviewDecisionActions = ({
  state,
  onAccept,
  onReject,
  onRevert,
  onReopen,
  size = "sm",
  emphasis = "primary",
  acceptDisabledReason,
  acceptLabel,
  acceptName,
  rejectLabel,
  rejectName,
  revertLabel,
  reopenLabel,
  acceptTooltip,
  rejectTooltip,
  disabledReason,
  applyingReason,
  className,
}: ReviewDecisionActionsProps) => {
  const controls = renderControls({
    acceptDisabledReason,
    acceptLabel,
    acceptName,
    acceptTooltip,
    disabledReason: state === "applying" ? applyingReason : disabledReason,
    emphasis,
    onAccept,
    onReject,
    onReopen,
    onRevert,
    rejectLabel,
    rejectName,
    rejectTooltip,
    reopenLabel,
    revertLabel,
    size,
    state,
  });
  if (controls === null) {
    return null;
  }

  return (
    <div
      className={cn("flex items-center gap-1.5", className)}
      data-slot="review-decision-actions"
    >
      {controls}
    </div>
  );
};

type RenderControlsOptions = Required<
  Pick<ReviewDecisionActionsProps, "emphasis" | "size" | "state">
> &
  Omit<
    ReviewDecisionActionsProps,
    "className" | "emphasis" | "size" | "state" | "applyingReason"
  >;

const renderControls = ({
  acceptDisabledReason,
  acceptLabel,
  acceptName,
  acceptTooltip,
  disabledReason,
  emphasis,
  onAccept,
  onReject,
  onReopen,
  onRevert,
  rejectLabel,
  rejectName,
  rejectTooltip,
  reopenLabel,
  revertLabel,
  size,
  state,
}: RenderControlsOptions): ReactNode => {
  switch (state) {
    case "pending":
    case "applying": {
      const acceptRefusal = disabledReason ?? acceptDisabledReason;
      return (
        <>
          {onAccept === undefined ? null : (
            <Button
              aria-label={acceptName}
              disabled={acceptRefusal !== undefined}
              disabledReason={acceptRefusal}
              onClick={onAccept}
              size={size}
              tooltip={acceptTooltip}
              variant={ACCEPT_VARIANT[emphasis]}
            >
              <CheckIcon />
              {acceptLabel}
            </Button>
          )}
          {onReject === undefined ? null : (
            <Button
              aria-label={rejectName}
              disabled={disabledReason !== undefined}
              disabledReason={disabledReason}
              onClick={onReject}
              size={size}
              tooltip={rejectTooltip}
              variant={REJECT_VARIANT[emphasis]}
            >
              <XIcon />
              {rejectLabel}
            </Button>
          )}
        </>
      );
    }
    case "accepted":
    case "rejected":
    case "dismissed":
      if (onRevert === undefined && onReopen === undefined) {
        return null;
      }
      return (
        <>
          {onRevert === undefined ? null : (
            <Button
              disabled={disabledReason !== undefined}
              disabledReason={disabledReason}
              onClick={onRevert}
              size={size}
              variant="muted"
            >
              {revertLabel}
            </Button>
          )}
          {onReopen === undefined ? null : (
            <Button
              aria-label={reopenLabel}
              disabled={disabledReason !== undefined}
              disabledReason={disabledReason}
              onClick={onReopen}
              size={size === "xs" ? "icon-xs" : "icon-sm"}
              variant="ghost"
            >
              <RotateCcwIcon />
            </Button>
          )}
        </>
      );
    default:
      state satisfies never;
      return panic(`Unhandled state: ${String(state)}`);
  }
};
